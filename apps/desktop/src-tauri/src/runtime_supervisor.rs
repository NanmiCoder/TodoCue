use std::{
    io::{BufRead, BufReader, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::{Child, Command},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::{windows::named_pipe::ClientOptions, TcpListener, TcpStream},
    sync::mpsc,
    task::spawn_blocking,
    time::{sleep, Instant},
};
use windows::Win32::{
    Foundation::{ERROR_PIPE_BUSY, HANDLE},
    System::{
        JobObjects::AssignProcessToJobObject,
        Threading::{
            CreateEventW, CreateWaitableTimerW, SetEvent, SetWaitableTimer, WaitForMultipleObjects,
            INFINITE,
        },
    },
};

const IDLE_CHECK: Duration = Duration::from_secs(60);
const FILETIME_EPOCH_MS: i64 = 11_644_473_600_000;

pub async fn run(
    mut command: Command,
    job: HANDLE,
    port: u16,
) -> Result<(), Box<dyn std::error::Error>> {
    // The chosen port can be taken by another program or fall inside a range Windows reserves
    // (Hyper-V, WSL and Docker reserve ports in blocks). Rather than exit and stay offline after
    // the task's three restarts, take any free port: the runtime writes the address it really
    // listens on to connection.json, which is where every client looks.
    let socket = match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)) {
        Ok(socket) => socket,
        Err(_) if port != 0 => std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?,
        Err(error) => return Err(error.into()),
    };
    socket.set_nonblocking(true)?;
    let listener = TcpListener::from_std(socket)?;
    command
        .env("TODOCUE_HOST_PID", std::process::id().to_string())
        .env(
            "TODOCUE_HOST_PORT",
            listener.local_addr()?.port().to_string(),
        );
    let mut waiting = None;
    loop {
        let mut child = command.spawn()?;
        if unsafe { AssignProcessToJobObject(job, HANDLE(child.as_raw_handle())) }.is_err() {
            let _ = child.kill();
            return Err("Could not supervise runtime process".into());
        }
        let wake = session(&mut child, &listener, &mut waiting).await;
        let status = child.wait()?;
        if let Some(deadline) = wake.filter(|_| status.success()) {
            waiting = wait_for_work(&listener, deadline).await.unwrap_or(None);
        } else {
            sleep(Duration::from_secs(3)).await;
        }
    }
}

async fn session(
    child: &mut Child,
    listener: &TcpListener,
    waiting: &mut Option<TcpStream>,
) -> Option<i64> {
    let stdout = child.stdout.take()?;
    let stdin = child.stdin.as_mut()?;
    let (sender, mut messages) = mpsc::channel(4);
    spawn_blocking(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if sender.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let pipe = loop {
        let line = messages.recv().await?;
        if let Some(pipe) = line.strip_prefix("READY ") {
            if let Some(id) = pipe.strip_prefix(r"\\.\pipe\todocue-") {
                if id.len() == 36
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                {
                    break pipe.to_owned();
                }
            }
        }
    };
    let transfers = Arc::new(());
    if let Some(client) = waiting.take() {
        forward(client, &pipe, &transfers);
    }
    let mut check = Instant::now() + IDLE_CHECK;
    loop {
        tokio::select! {
            message = messages.recv() => { message?; },
            accepted = listener.accept() => {
                if let Ok((client, _)) = accepted {
                    forward(client, &pipe, &transfers);
                    check = Instant::now() + IDLE_CHECK;
                } else {
                    sleep(Duration::from_millis(100)).await;
                }
            }
            _ = tokio::time::sleep_until(check) => {
                let count = Arc::strong_count(&transfers) - 1;
                writeln!(stdin, "SLEEP {count}").ok()?;
                loop {
                    let answer = messages.recv().await?;
                    if answer == "BUSY" {
                        break;
                    }
                    if let Some(deadline) = answer.strip_prefix("SLEEP ") {
                        return deadline.parse().ok();
                    }
                }
                check = Instant::now() + IDLE_CHECK;
            }
        }
    }
}

fn forward(mut client: TcpStream, pipe: &str, transfers: &Arc<()>) {
    let transfer = Arc::clone(transfers);
    let pipe = pipe.to_owned();
    tokio::spawn(async move {
        let _transfer = transfer;
        let _ = client.set_nodelay(true);
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            match ClientOptions::new().open(&pipe) {
                Ok(mut upstream) => {
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
                    break;
                }
                Err(error)
                    if error.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32)
                        && Instant::now() < until =>
                {
                    sleep(Duration::from_millis(10)).await
                }
                Err(_) => break,
            }
        }
    });
}

async fn wait_for_work(
    listener: &TcpListener,
    deadline: i64,
) -> Result<Option<TcpStream>, Box<dyn std::error::Error>> {
    let due = deadline
        .checked_add(FILETIME_EPOCH_MS)
        .and_then(|value| value.checked_mul(10_000))
        .ok_or("Invalid wake deadline")?;
    let timer = unsafe { OwnedHandle::from_raw_handle(CreateWaitableTimerW(None, false, None)?.0) };
    let cancel = unsafe { OwnedHandle::from_raw_handle(CreateEventW(None, true, false, None)?.0) };
    let wait_cancel = cancel.try_clone()?;
    unsafe { SetWaitableTimer(HANDLE(timer.as_raw_handle()), &due, 0, None, None, false)? };
    let mut alarm = spawn_blocking(move || unsafe {
        WaitForMultipleObjects(
            &[
                HANDLE(timer.as_raw_handle()),
                HANDLE(wait_cancel.as_raw_handle()),
            ],
            false,
            INFINITE,
        );
    });
    tokio::select! {
        _ = &mut alarm => Ok(None),
        accepted = listener.accept() => {
            unsafe { SetEvent(HANDLE(cancel.as_raw_handle()))? };
            Ok(Some(accepted?.0))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::windows::named_pipe::ServerOptions,
        time::timeout,
    };

    fn utc_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    #[tokio::test(flavor = "current_thread")]
    async fn absolute_alarm_wakes_without_an_incoming_request() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let due = utc_ms() + 100;
        let result = timeout(Duration::from_secs(2), wait_for_work(&listener, due))
            .await
            .unwrap()
            .unwrap();
        assert!(result.is_none());
        assert!(utc_ms() >= due - 20);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn request_cancels_alarm_and_reaches_pipe_once_after_wake() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        client.write_all(b"request").await.unwrap();
        let waiting = timeout(
            Duration::from_secs(2),
            wait_for_work(&listener, utc_ms() + 5000),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();
        let pipe = format!(r"\\.\pipe\todocue-test-{}", std::process::id());
        let mut server = ServerOptions::new().create(&pipe).unwrap();
        let transfers = Arc::new(());
        forward(waiting, &pipe, &transfers);
        assert_eq!(Arc::strong_count(&transfers), 2);
        timeout(Duration::from_secs(2), async {
            server.connect().await.unwrap();
            let mut received = [0; 7];
            server.read_exact(&mut received).await.unwrap();
            assert_eq!(&received, b"request");
            server.write_all(b"success").await.unwrap();
            client.read_exact(&mut received).await.unwrap();
            assert_eq!(&received, b"success");
        })
        .await
        .unwrap();
    }
}

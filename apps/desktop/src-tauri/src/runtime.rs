use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
#[cfg(windows)]
use tauri::Manager;
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, RwLock};

use crate::board_cache::BoardCache;

/// How long one board response may serve other surfaces when nothing changed (see `board_cache`).
const BOARD_REUSE: Duration = Duration::from_secs(1);
/// While the runtime stays unreachable, set it up again after this long, then twice as long each
/// time, up to `RETRY_MAX`: a crashed or never-started service used to need the Retry button.
const RETRY_FIRST: Duration = Duration::from_secs(20);
const RETRY_MAX: Duration = Duration::from_secs(300);
/// A recorded start failure older than this no longer explains the current state.
const STARTUP_ERROR_FRESH: Duration = Duration::from_secs(15 * 60);

/// The runtime's last start failure (`logs/startup-error.json`, written by the runtime and the
/// Windows host), as "Runtime failed to start [CODE]: message", if it is recent.
pub fn startup_error(home: &std::path::Path, now: std::time::SystemTime) -> Option<String> {
    #[derive(Deserialize)]
    struct Recorded {
        code: Option<String>,
        message: String,
    }
    let path = home.join("logs").join("startup-error.json");
    // Each failed start rewrites the file, so its age is the age of the latest failure.
    let written = std::fs::metadata(&path).and_then(|meta| meta.modified()).ok()?;
    if now.duration_since(written).unwrap_or_default() > STARTUP_ERROR_FRESH {
        return None;
    }
    let recorded: Recorded = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    let message: String = recorded.message.chars().take(300).collect();
    Some(match recorded.code {
        Some(code) => format!("Runtime failed to start [{code}]: {message}"),
        None => format!("Runtime failed to start: {message}"),
    })
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub base_url: String,
    pub token: String,
    pub pid: u32,
    pub started_at: String,
    #[serde(default)]
    pub windows_sleeping: bool,
}

#[cfg(windows)]
fn sleeping_host(connection: &Connection) -> bool {
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_TIMEOUT},
        System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    };
    if !connection.windows_sleeping {
        return false;
    }
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_SYNCHRONIZE, false, connection.pid) else {
            return false;
        };
        let running = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
        let _ = CloseHandle(process);
        running
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub online: bool,
    pub message: Option<String>,
    pub generation: Option<String>,
}

pub struct Runtime {
    pub home: PathBuf,
    client: reqwest::Client,
    status: Arc<RwLock<Status>>,
    started: AtomicBool,
    bootstrap_error: RwLock<Option<String>>,
    bootstrap: Mutex<()>,
    board: BoardCache,
    /// Where the packaged runtime is, once `ensure_started` has run, for automatic retries.
    resources: Mutex<Option<PathBuf>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub method: String,
    pub path: String,
    pub body: Option<Value>,
    pub idempotency_key: Option<String>,
}

pub fn validate_connection(value: &Connection) -> Result<(), String> {
    let url = url::Url::parse(&value.base_url).map_err(|e| e.to_string())?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none()
        || url.path() != "/"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || value.token.len() < 20
    {
        return Err("Invalid local runtime connection".into());
    }
    Ok(())
}

pub fn validate_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains(['\\', '#'])
        || path
            .split('?')
            .next()
            .unwrap_or("")
            .split('/')
            .any(|segment| segment == "." || segment == ".." || segment.contains('%'))
    {
        return Err("Invalid API path".into());
    }
    let allowed = [
        "health",
        "board",
        "context",
        "today",
        "next",
        "tasks",
        "projects",
        "series",
        "reminders",
        "periodic-reminders",
        "ordering",
        "doctor",
        "notifications",
        "export",
        "desktop",
        "focus",
        "planner",
        "reminder-policy",
        "protection",
        "trash",
        "backups",
        "inbox",
        "checklists",
        "activity",
        "agent-review",
    ];
    if !allowed.contains(
        &path
            .trim_start_matches('/')
            .split(['/', '?'])
            .next()
            .unwrap_or(""),
    ) {
        return Err("Unknown API resource".into());
    }
    Ok(())
}

impl Runtime {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            client: reqwest::Client::builder()
                // Only ever 127.0.0.1: an HTTP_PROXY / ALL_PROXY in the environment (common with
                // proxy tools) must not route these requests away, or the app never connects.
                .no_proxy()
                .connect_timeout(Duration::from_secs(2))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("HTTP client"),
            status: Arc::default(),
            started: AtomicBool::new(false),
            bootstrap_error: RwLock::new(None),
            bootstrap: Mutex::new(()),
            board: BoardCache::new(BOARD_REUSE),
            resources: Mutex::new(None),
        }
    }
    /// Why the runtime is unreachable, best first: setup failed, the runtime failed to start, or
    /// the plain fallback.
    async fn offline_reason(&self, fallback: String) -> String {
        if let Some(message) = self.bootstrap_error.read().await.clone() {
            return message;
        }
        startup_error(&self.home, std::time::SystemTime::now()).unwrap_or(fallback)
    }
    /// Set the runtime up again when it has stayed unreachable long enough (see `RETRY_FIRST`).
    async fn retry_if_due(&self, app: &AppHandle, offline_since: &mut Option<tokio::time::Instant>, wait: &mut Duration) {
        let now = tokio::time::Instant::now();
        let since = *offline_since.get_or_insert(now);
        if now.duration_since(since) < *wait {
            return;
        }
        let Some(resources) = self.resources.lock().await.clone() else {
            return;
        };
        let _ = self.ensure_started(app, resources).await;
        *offline_since = Some(tokio::time::Instant::now());
        *wait = (*wait * 2).min(RETRY_MAX);
    }
    /// Startup and an explicit retry use the same serialized, idempotent installer.
    /// Run outside the UI thread; Windows task registration can take several seconds.
    pub async fn ensure_started(&self, app: &AppHandle, resources: PathBuf) -> Result<(), String> {
        let _guard = self.bootstrap.lock().await;
        *self.resources.lock().await = Some(resources.clone());
        // A development host can use desktop:dev's external runtime.
        if cfg!(debug_assertions) && !resources.join("runtime").exists() {
            return Ok(());
        }
        let home = self.home.clone();
        let result =
            tauri::async_runtime::spawn_blocking(move || bootstrap_runtime(&resources, &home))
                .await
                .map_err(|error| error.to_string())
                .and_then(|result| result);
        match &result {
            Ok(()) => *self.bootstrap_error.write().await = None,
            Err(message) => self.bootstrap_failed(app, message.clone()).await,
        }
        result
    }
    pub async fn bootstrap_failed(&self, app: &AppHandle, message: String) {
        *self.bootstrap_error.write().await = Some(message.clone());
        self.publish(
            app,
            Status {
                message: Some(message),
                ..Status::default()
            },
        )
        .await;
    }
    async fn connection(&self) -> Result<Connection, String> {
        let bytes = tokio::fs::read(self.home.join("connection.json"))
            .await
            .map_err(|_| {
                "Runtime unavailable. Reopen TodoCue to start its background service.".to_string()
            })?;
        let connection: Connection = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        validate_connection(&connection)?;
        Ok(connection)
    }
    pub async fn request(&self, input: Request) -> Result<Value, String> {
        validate_path(&input.path)?;
        if input.method == "GET" && input.path == "/board" {
            // Panel, notch and tray reload together after each change: let them share one fetch.
            return self.board.get_or_fetch(|| self.send(input)).await;
        }
        let write = input.method != "GET";
        let result = self.send(input).await;
        if write {
            // After the write has committed (or failed), so no board read before it can be reused.
            self.board.invalidate();
        }
        result
    }
    #[cfg(windows)]
    pub async fn consume_toast(&self, ticket: String) -> Result<(), &'static str> {
        let _guard = self.bootstrap.lock().await;
        let result = self
            .send(Request {
                method: "POST".into(),
                path: "/toast-actions".into(),
                body: Some(json!({ "ticket": ticket })),
                idempotency_key: None,
            })
            .await
            .map_err(|_| "The reminder service is unavailable")?;
        match result["status"].as_u64() {
            Some(200) if result["body"]["ok"] == true => Ok(()),
            Some(409) => Err("The reminder action has expired"),
            _ => Err("The reminder action failed"),
        }
    }
    async fn send(&self, input: Request) -> Result<Value, String> {
        if !["GET", "POST", "PUT", "PATCH", "DELETE"].contains(&input.method.as_str()) {
            return Err("Unsupported API method".into());
        }
        let connection = self.connection().await?;
        let method =
            reqwest::Method::from_bytes(input.method.as_bytes()).map_err(|e| e.to_string())?;
        let mut request = self
            .client
            .request(
                method,
                format!(
                    "{}/v1{}",
                    connection.base_url.trim_end_matches('/'),
                    input.path
                ),
            )
            .bearer_auth(connection.token)
            .timeout(Duration::from_secs(15));
        if let Some(body) = input.body {
            request = request.json(&body);
        }
        if let Some(key) = input.idempotency_key {
            request = request.header("Idempotency-Key", key);
        }
        let response = request.send().await.map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let body: Value = response.json().await.map_err(|e| e.to_string())?;
        Ok(json!({ "status": status, "body": body }))
    }
    pub async fn subscribe(self: &Arc<Self>, app: AppHandle) -> Status {
        if !self.started.swap(true, Ordering::SeqCst) {
            let runtime = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                runtime.stream(app).await;
            });
        }
        self.status.read().await.clone()
    }
    async fn publish(&self, app: &AppHandle, status: Status) {
        {
            let mut previous = self.status.write().await;
            if previous.online == status.online
                && previous.message == status.message
                && previous.generation == status.generation
            {
                return;
            }
            *previous = status.clone();
        }
        self.board.invalidate();
        #[cfg(windows)]
        if let Some(desktop) = app.try_state::<crate::Desktop>() {
            desktop.resident.tray_refresh.notify_one();
        }
        let _ = app.emit("runtime:state", &status);
    }
    async fn stream(&self, app: AppHandle) {
        let mut identity: Option<Connection> = None;
        let mut last_seq = 0_i64;
        let mut offline_since = None;
        let mut retry_wait = RETRY_FIRST;
        loop {
            let connection = match self.connection().await {
                Ok(value) => value,
                Err(message) => {
                    let message = self.offline_reason(message).await;
                    self.publish(
                        &app,
                        Status {
                            message: Some(message),
                            ..Status::default()
                        },
                    )
                    .await;
                    self.retry_if_due(&app, &mut offline_since, &mut retry_wait).await;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
            };
            #[cfg(windows)]
            if sleeping_host(&connection) && self.status.read().await.online {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
            if identity.as_ref() != Some(&connection) {
                last_seq = 0;
                identity = Some(connection.clone());
            }
            let generation = format!("{}:{}", connection.pid, connection.started_at);
            let request = self
                .client
                .get(format!(
                    "{}/v1/events",
                    connection.base_url.trim_end_matches('/')
                ))
                .bearer_auth(&connection.token)
                .header("Accept", "text/event-stream")
                .header("Last-Event-ID", last_seq);
            #[cfg(windows)]
            let request = request.header("X-TodoCue-Desktop", "1");
            let response = request.send().await;
            if let Ok(response) = response {
                if response.status().is_success() {
                    #[cfg(windows)]
                    if self
                        .connection()
                        .await
                        .is_ok_and(|current| current != connection)
                    {
                        continue;
                    }
                    *self.bootstrap_error.write().await = None;
                    offline_since = None;
                    retry_wait = RETRY_FIRST;
                    self.publish(
                        &app,
                        Status {
                            online: true,
                            message: None,
                            generation: Some(generation.clone()),
                        },
                    )
                    .await;
                    let mut stream = response.bytes_stream();
                    let mut parser = SseParser::default();
                    let mut verify = tokio::time::interval(Duration::from_secs(if cfg!(windows) {
                        30
                    } else {
                        1
                    }));
                    verify.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    verify.tick().await;
                    loop {
                        tokio::select! {
                            bytes = stream.next() => match bytes {
                                Some(Ok(bytes)) => {
                                    for event in parser.feed(&bytes) {
                                        if let Some(seq) = event.get("seq").and_then(Value::as_i64) {
                                            if seq > 0 && seq <= last_seq { continue; }
                                            if seq > 0 { last_seq = seq; }
                                        }
                                        self.board.invalidate();
                                        let _ = app.emit("runtime:event", event);
                                        #[cfg(windows)]
                                        if let Some(desktop) = app.try_state::<crate::Desktop>() {
                                            desktop.resident.tray_refresh.notify_one();
                                        }
                                    }
                                },
                                _ => break,
                            },
                            _ = verify.tick() => {
                                if self.connection().await.ok().as_ref() != Some(&connection) { break; }
                            }
                        }
                    }
                }
            }
            #[cfg(windows)]
            if self
                .connection()
                .await
                .is_ok_and(|current| sleeping_host(&current) || current != connection)
            {
                continue;
            }
            let message = self.offline_reason("Runtime disconnected".into()).await;
            self.publish(
                &app,
                Status {
                    online: false,
                    message: Some(message),
                    generation: Some(generation),
                },
            )
            .await;
            self.retry_if_due(&app, &mut offline_since, &mut retry_wait).await;
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

fn bootstrap_runtime(resources: &std::path::Path, home: &std::path::Path) -> Result<(), String> {
    // Tauri's resource_dir is canonicalized (\\?\C:\... on Windows).
    // Node 26 rejects a verbatim main-module path with EISDIR while resolving C:.
    let runtime = dunce::simplified(resources).join("runtime");
    let node = runtime.join(if cfg!(windows) {
        "bin/node.exe"
    } else {
        "bin/node"
    });
    let result = (|| {
        if !node.is_file() {
            return Err(format!(
                "Packaged runtime missing: {}. Reinstall TodoCue.",
                node.display()
            ));
        }
        let mut command = std::process::Command::new(&node);
        command
            .arg(runtime.join("packages/cli/dist/index.js"))
            .arg("--home")
            .arg(home)
            .arg("--json")
            .arg("bootstrap")
            // Explorer's working directory can be a protected system directory.
            .current_dir(&runtime);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let output = command.output().map_err(|error| error.to_string())?;
        if output.status.success() {
            return Ok(());
        }
        Err(format!(
            "Runtime setup failed ({}): {}{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ))
    })();
    let logs = home.join("logs");
    if std::fs::create_dir_all(&logs).is_ok() {
        let message = result
            .as_ref()
            .err()
            .map(String::as_str)
            .unwrap_or("Runtime setup succeeded");
        let _ = std::fs::write(logs.join("desktop-bootstrap.log"), message);
    }
    result
}

#[derive(Default)]
pub struct SseParser {
    bytes: Vec<u8>,
    data: Vec<String>,
    data_size: usize,
}
impl SseParser {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        self.bytes.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some(end) = self.bytes.iter().position(|byte| *byte == b'\n') {
            let line = self.bytes.drain(..=end).collect::<Vec<_>>();
            let line = String::from_utf8_lossy(&line)
                .trim_end_matches(['\r', '\n'])
                .to_string();
            if line.is_empty() {
                if let Ok(value) = serde_json::from_str::<Value>(&self.data.join("\n")) {
                    events.push(value);
                }
                self.data.clear();
                self.data_size = 0;
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data_size += data.len();
                if self.data_size <= 1_048_576 {
                    self.data
                        .push(data.strip_prefix(' ').unwrap_or(data).to_string());
                } else {
                    self.data.clear();
                }
            }
        }
        // Events are tiny. Bound a malformed connection without retaining unbounded bytes.
        if self.bytes.len() > 1_048_576 {
            self.bytes.clear();
            self.data.clear();
            self.data_size = 0;
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn node_bootstraps_from_tauris_verbatim_resource_path() {
        let root = std::env::temp_dir().join(format!(
            "todocue-node-资源 with spaces-{}",
            std::process::id()
        ));
        let resources = root.join("app");
        let runtime = resources.join("runtime");
        std::fs::create_dir_all(runtime.join("bin")).unwrap();
        std::fs::create_dir_all(runtime.join("packages/cli/dist")).unwrap();
        let node = std::process::Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .expect("Node 24+ is required");
        assert!(node.status.success());
        std::fs::copy(
            String::from_utf8(node.stdout).unwrap().trim(),
            runtime.join("bin/node.exe"),
        )
        .unwrap();
        std::fs::write(
            runtime.join("packages/cli/dist/index.js"),
            r#"
            const assert = require('node:assert/strict');
            assert.equal(process.argv[2], '--home');
            assert.equal(process.argv[4], '--json');
            assert.equal(process.argv[5], 'bootstrap');
            assert.equal(require('node:path').basename(process.cwd()), 'runtime');
            console.log(JSON.stringify({ running: true }));
        "#,
        )
        .unwrap();
        let canonical = std::fs::canonicalize(&resources).unwrap();
        assert!(canonical.to_string_lossy().starts_with(r"\\?\"));
        let home = root.join("data home");
        bootstrap_runtime(&canonical, &home).unwrap();
        assert_eq!(
            std::fs::read_to_string(home.join("logs/desktop-bootstrap.log")).unwrap(),
            "Runtime setup succeeded"
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn missing_packaged_runtime_is_reported_and_logged_instead_of_silently_skipped() {
        let root =
            std::env::temp_dir().join(format!("todocue-bootstrap-missing-{}", std::process::id()));
        let home = root.join("data with spaces");
        let message = bootstrap_runtime(&root.join("app"), &home).unwrap_err();
        assert!(message.contains("Packaged runtime missing:"));
        assert_eq!(
            std::fs::read_to_string(home.join("logs/desktop-bootstrap.log")).unwrap(),
            message
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn failed_setup_preserves_the_process_error_in_the_diagnostic_log() {
        let root =
            std::env::temp_dir().join(format!("todocue-bootstrap-failed-{}", std::process::id()));
        let runtime = root.join("app/runtime");
        std::fs::create_dir_all(runtime.join("bin")).unwrap();
        // A test executable rejects the CLI flags, exercising the real subprocess failure path.
        let node = runtime.join(if cfg!(windows) {
            "bin/node.exe"
        } else {
            "bin/node"
        });
        std::fs::copy(std::env::current_exe().unwrap(), node).unwrap();
        let home = root.join("data");
        let message = bootstrap_runtime(&root.join("app"), &home).unwrap_err();
        assert!(message.contains("Runtime setup failed ("));
        assert_eq!(
            std::fs::read_to_string(home.join("logs/desktop-bootstrap.log")).unwrap(),
            message
        );
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn a_recent_start_failure_explains_the_offline_state_and_an_old_one_does_not() {
        let home = std::env::temp_dir().join(format!("todocue-startup-{}", std::process::id()));
        std::fs::create_dir_all(home.join("logs")).unwrap();
        assert_eq!(startup_error(&home, std::time::SystemTime::now()), None);
        std::fs::write(
            home.join("logs/startup-error.json"),
            r#"{"at":"2026-12-15T10:00:00.000Z","code":"SQLITE_BUSY","message":"database is locked"}"#,
        )
        .unwrap();
        let now = std::time::SystemTime::now();
        assert_eq!(
            startup_error(&home, now).as_deref(),
            Some("Runtime failed to start [SQLITE_BUSY]: database is locked")
        );
        assert_eq!(startup_error(&home, now + Duration::from_secs(16 * 60)), None);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn rejects_remote_and_credentialed_urls() {
        for base_url in [
            "https://127.0.0.1:47831",
            "http://evil.test:47831",
            "http://user@127.0.0.1:47831",
            "http://127.0.0.1:47831/x",
        ] {
            assert!(validate_connection(&Connection {
                base_url: base_url.into(),
                token: "a".repeat(32),
                pid: 1,
                windows_sleeping: false,
                started_at: "now".into()
            })
            .is_err());
        }
    }
    #[test]
    fn rejects_path_escape() {
        for path in [
            "//evil.test",
            "/tasks/../doctor",
            "/tasks/%2e%2e/doctor",
            "/tasks\\evil",
            "/events",
            "/tasks#evil",
        ] {
            assert!(validate_path(path).is_err());
        }
        assert!(validate_path("/tasks/t_123?status=todo").is_ok());
    }
    #[test]
    fn incremental_utf8_and_crlf() {
        let input = "event: task.created\r\ndata: {\"seq\":1,\"title\":\"中文\"}\r\n\r\n: ping\n\ndata: bad\n\ndata: {\"seq\":2}\n\n";
        let mut parser = SseParser::default();
        let mut results = Vec::new();
        for byte in input.as_bytes() {
            results.extend(parser.feed(&[*byte]));
        }
        assert_eq!(results.len(), 2);
        assert_eq!(results[0]["title"], "中文");
        assert_eq!(results[1]["seq"], 2);
    }
}

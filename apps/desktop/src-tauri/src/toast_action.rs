use crate::windows_home;
use std::path::Path;

pub fn parse(argument: &str, home: &Path) -> Option<String> {
    let (ticket, origin) = argument
        .strip_prefix("todocue://toast/")?
        .split_once("?home=")?;
    if ticket.len() != 64
        || !ticket
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || origin != windows_home::home_id(home)
    {
        return None;
    }
    Some(ticket.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_canonical_tickets_for_the_current_home() {
        let home = Path::new(r"C:\Data\TodoCue");
        let origin = windows_home::home_id(home);
        let ticket = "a4".repeat(32);
        let url = format!("todocue://toast/{ticket}?home={origin}");
        assert_eq!(parse(&url, home), Some(ticket.clone()));
        assert_eq!(parse(&url, Path::new(r"C:\Data\Other")), None);
        for invalid in [
            format!("{url}#x"),
            format!("{url}&home={origin}"),
            format!("{url}&action=complete"),
            format!("todocue://toast/{ticket}"),
            url.replace("toast/", "toast:80/"),
            url.replace("toast/", "user@toast/"),
            url.replace("toast/", "toast/../"),
            url.replace("toast/", "task/"),
            url.replace(&ticket, &ticket.to_uppercase()),
            url.replace(&ticket, &ticket[1..]),
            url.replacen("a4", "%614", 1),
            url.replacen("a4", "az", 1),
        ] {
            assert_eq!(parse(&invalid, home), None);
        }
    }
}

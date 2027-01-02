use super::*;
use std::fs;

#[test]
fn only_bounded_documents_under_the_open_directory() {
    let top = tempfile::tempdir().unwrap();
    let root = Root::open(top.path()).unwrap();
    let path = |name: &str| top.path().join(name);
    fs::create_dir(path("notes")).unwrap();
    for extension in ["txt", "CSV", "md", "docx", "xlsx", "pdf"] {
        let name = format!("notes/report.{extension}");
        fs::write(path(&name), b"two").unwrap();
        assert_eq!(root.read(&name, || {}).unwrap(), b"two");
    }
    fs::write(path("notes/program.js"), "hidden").unwrap();
    fs::File::create(path("big.txt"))
        .unwrap()
        .set_len(11 * 1024 * 1024)
        .unwrap();
    assert_eq!(root.list("", None).unwrap().paths, ["notes/"]);
    assert_eq!(root.list("", Some("REPORT")).unwrap().paths.len(), 6);
    assert_eq!(
        root.list("", Some("port.md")).unwrap().paths,
        ["notes/report.md"]
    );
    for bad in [
        "/notes/report.md",
        "../secret.txt",
        "notes/../notes/report.md",
        "notes/./report.md",
        "C:/report.md",
        "notes\\report.md",
        "notes//report.md",
        "notes/program.js",
        "big.txt",
        "notes/report.md:other.txt",
    ] {
        assert!(root.read(bad, || {}).is_err(), "{bad}");
    }
    assert!(root.list("..", None).is_err());
}

#[cfg(unix)]
#[test]
fn no_links_devices_sockets_or_pipes() {
    use std::os::unix::{fs::symlink, net::UnixListener};
    let top = tempfile::tempdir().unwrap();
    let child = top.path().join("child");
    fs::create_dir(&child).unwrap();
    let root = Root::open(&child).unwrap();
    fs::write(top.path().join("secret.txt"), "outside").unwrap();
    symlink("..", child.join("up")).unwrap();
    symlink("../secret.txt", child.join("link.txt")).unwrap();
    symlink("/dev/zero", child.join("zero.txt")).unwrap();
    fs::hard_link(top.path().join("secret.txt"), child.join("hard.txt")).unwrap();
    let _socket = UnixListener::bind(child.join("socket.txt")).unwrap();
    assert!(std::process::Command::new("mkfifo")
        .arg(child.join("pipe.txt"))
        .status()
        .unwrap()
        .success());
    assert!(root.list("", Some("")).unwrap().paths.is_empty());
    for bad in [
        "up/secret.txt",
        "link.txt",
        "zero.txt",
        "hard.txt",
        "socket.txt",
        "pipe.txt",
    ] {
        assert!(root.read(bad, || {}).is_err(), "{bad}");
    }
}

#[cfg(unix)]
#[test]
fn a_replaced_parent_or_a_change_during_read_discards_the_result() {
    let top = tempfile::tempdir().unwrap();
    let root = Root::open(top.path()).unwrap();
    let dir = top.path().join("notes");
    let file = dir.join("a.txt");
    fs::create_dir(&dir).unwrap();
    fs::write(&file, "first").unwrap();
    assert!(root
        .read("notes/a.txt", || fs::write(&file, "changed").unwrap())
        .is_err());
    assert!(root
        .read("notes/a.txt", || {
            fs::rename(&dir, top.path().join("moved")).unwrap();
            fs::create_dir(&dir).unwrap();
            fs::write(&file, "changed").unwrap();
        })
        .is_err());
    let mut handles = Handles::default();
    let mut saved = Permissions::default();
    let id = handles.choose("a".into(), dir.clone()).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    saved
        .action(
            &mut handles,
            "a",
            Action::Allow {
                id,
                chat: "one".into(),
            },
        )
        .unwrap();
    fs::rename(&dir, top.path().join("old")).unwrap();
    fs::create_dir(&dir).unwrap();
    for mut handles in [handles, Handles::default()] {
        assert!(handles.root(&saved.grants[0]).is_err());
    }
}

#[test]
fn approval_is_local_to_this_chat_and_the_result_survives_restart_until_revocation() {
    let top = tempfile::tempdir().unwrap();
    let documents = tempfile::tempdir().unwrap();
    let keyring = keyring_core::mock::Store::new().unwrap();
    let values = SealedValues::new(top.path().into(), move || Some(keyring.clone()));
    let place = "chat folders.account";
    let mut permissions = Permissions::load(&values, place).unwrap();
    let mut handles = Handles::default();
    let picked = handles
        .choose("account".into(), documents.path().into())
        .unwrap();
    let id = picked["id"].as_str().unwrap().to_owned();
    let begin = |chat: &str| Action::Begin {
        chat: chat.into(),
        run: "r".into(),
    };
    assert!(permissions
        .action(&mut handles, "account", begin("one"))
        .unwrap()
        .is_null());
    permissions
        .action(
            &mut handles,
            "account",
            Action::Allow {
                id: id.clone(),
                chat: "one".into(),
            },
        )
        .unwrap();
    assert!(permissions
        .action(&mut handles, "account", begin("two"))
        .unwrap()
        .is_null());
    let start = permissions
        .action(&mut handles, "account", begin("one"))
        .unwrap();
    assert_eq!(start["token"].as_str().unwrap().len(), 64);
    assert!(start.get("path").is_none());
    let note = |text| Action::Remember {
        run: "r".into(),
        step: "s".into(),
        result: json!({"text":text}),
        version: Some(("0/note.txt".to_string(), "a".repeat(64))),
    };
    permissions
        .action(&mut handles, "account", note("first"))
        .unwrap();
    values
        .set(
            place,
            "permissions",
            &serde_json::to_string(&permissions).unwrap(),
        )
        .unwrap();
    let mut restored = Permissions::load(&values, place).unwrap();
    let mut handles = Handles::default();
    assert_eq!(
        restored
            .action(&mut handles, "account", begin("one"))
            .unwrap(),
        start
    );
    assert_eq!(
        restored
            .action(&mut handles, "account", note("again"))
            .unwrap()["text"],
        "first"
    );
    assert_eq!(restored.runs["r"].versions["0/note.txt"], "a".repeat(64));
    assert!(restored.grant("r", 0, 0).is_err());
    assert!(restored.grant("r", 1, 4_000_000_000_000).is_err());
    assert!(restored.grant("r", 0, 4_000_000_000_000).is_ok());
    restored
        .action(&mut handles, "account", Action::Remove { id, chat: None })
        .unwrap();
    assert!(restored.grant("r", 0, 4_000_000_000_000).is_err());
    assert!(restored.grants.is_empty());
}

#[test]
fn a_renamed_folder_is_told_and_keeps_its_permission_when_picked_again() {
    let top = tempfile::tempdir().unwrap();
    let (before, after) = (top.path().join("before"), top.path().join("after"));
    fs::create_dir(&before).unwrap();
    let mut handles = Handles::default();
    let mut saved = Permissions::default();
    let allow = |saved: &mut Permissions, handles: &mut Handles, path: &PathBuf, chat: &str| {
        let picked = handles.choose("a".into(), path.clone()).unwrap();
        let id = picked["id"].as_str().unwrap().to_owned();
        let chat = chat.to_owned();
        saved
            .action(handles, "a", Action::Allow { id, chat })
            .unwrap();
        saved
            .action(handles, "a", Action::Folders { chat: None })
            .unwrap()
    };
    assert_eq!(
        allow(&mut saved, &mut handles, &before, "one")[0]["available"],
        true
    );
    fs::rename(&before, &after).unwrap();
    let listed = saved
        .action(&mut handles, "a", Action::Folders { chat: None })
        .unwrap();
    assert_eq!(listed[0]["available"], false);
    let listed = allow(&mut saved, &mut handles, &after, "two");
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert_eq!(listed[0]["name"], "after");
    assert_eq!(listed[0]["chats"], json!(["one", "two"]));
    assert_eq!(listed[0]["available"], true);
}

fn sealed(dir: &std::path::Path) -> SealedValues {
    let keyring = keyring_core::mock::Store::new().unwrap();
    SealedValues::new(dir.into(), move || Some(keyring.clone()))
}

#[test]
fn expiry_rewrites_the_sealed_journal_and_sign_out_forgets_the_account() {
    let top = tempfile::tempdir().unwrap();
    let values = sealed(top.path());
    let mut handles = Handles::default();
    let mut saved = Permissions::default();
    let picked = handles.choose("a".into(), top.path().into()).unwrap();
    let id = picked["id"].as_str().unwrap().to_owned();
    saved
        .action(
            &mut handles,
            "a",
            Action::Allow {
                id,
                chat: "one".into(),
            },
        )
        .unwrap();
    for run in ["old", "current"] {
        saved
            .action(
                &mut handles,
                "a",
                Action::Begin {
                    run: run.into(),
                    chat: "one".into(),
                },
            )
            .unwrap();
        saved
            .runs
            .get_mut(run)
            .unwrap()
            .results
            .insert("s".into(), json!({"text": format!("{run} result")}));
    }
    saved.runs.get_mut("old").unwrap().until = SystemTime::UNIX_EPOCH;
    let place = "chat folders.a";
    values.open(place).unwrap();
    values
        .set(
            place,
            "permissions",
            &serde_json::to_string(&saved).unwrap(),
        )
        .unwrap();
    let restored = Permissions::load(&values, place).unwrap();
    assert_eq!(restored.runs.len(), 1);
    let Opened::Ready { items, .. } = values.open(place).unwrap() else {
        panic!()
    };
    assert!(!items[0].1.contains("old result"));
    assert!(items[0].1.contains("current result"));
    handles.choose("a".into(), top.path().into()).unwrap();
    handles.clear("a", &values).unwrap();
    assert!(handles.open.is_empty() && handles.chosen.is_empty());
    let restored = Permissions::load(&values, place).unwrap();
    assert!(restored.runs.is_empty() && restored.grants.is_empty());
}

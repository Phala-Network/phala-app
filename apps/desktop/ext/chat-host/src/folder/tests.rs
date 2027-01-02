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
    assert_eq!(root.list("", None, false).unwrap().paths, ["notes/"]);
    assert_eq!(root.list("", Some("REPORT"), false).unwrap().paths.len(), 6);
    assert_eq!(
        root.list("", Some("port.md"), false).unwrap().paths,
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
    assert!(root.list("..", None, false).is_err());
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
    assert!(root.list("", Some(""), false).unwrap().paths.is_empty());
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
                scope: Scope::Read,
                id,
                chat: "one".into(),
            },
        )
        .unwrap();
    fs::rename(&dir, top.path().join("old")).unwrap();
    fs::create_dir(&dir).unwrap();
    assert!(saved.grants[0].open().is_err());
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
        create: false,
        moving: false,
        edit: false,
        folders: None,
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
                scope: Scope::Read,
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
            .action(
                handles,
                "a",
                Action::Allow {
                    scope: Scope::Read,
                    id,
                    chat,
                },
            )
            .unwrap();
        access::display(saved.grants.clone(), true)
    };
    assert_eq!(
        allow(&mut saved, &mut handles, &before, "one")[0]["available"],
        true
    );
    fs::rename(&before, &after).unwrap();
    let listed = access::display(saved.grants.clone(), true);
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
                scope: Scope::Read,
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
                    create: false,
                    moving: false,
                    edit: false,
                    folders: None,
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

#[test]
fn a_stuck_read_holds_neither_permissions_nor_other_files_and_is_rechecked() {
    use std::{sync::mpsc, thread};
    let top = tempfile::tempdir().unwrap();
    let docs = tempfile::tempdir().unwrap();
    let values = sealed(top.path());
    let handles = Mutex::new(Handles::default());
    let store = Store {
        account: "a",
        values: &values,
        handles: &handles,
    };
    let picked = handles
        .lock()
        .unwrap()
        .choose("a".into(), docs.path().into())
        .unwrap();
    let id = picked["id"].as_str().unwrap().to_owned();
    store
        .control(Action::Allow {
            scope: Scope::Read,
            id: id.clone(),
            chat: "one".into(),
        })
        .unwrap();
    assert!(handles.lock().unwrap().open.is_empty());
    store
        .control(Action::Add {
            id: id.clone(),
            chat: "two".into(),
        })
        .unwrap();
    for chat in ["one", "two"] {
        store
            .control(Action::Begin {
                create: false,
                moving: false,
                edit: false,
                folders: None,
                chat: chat.into(),
                run: chat.into(),
            })
            .unwrap();
    }
    let until = 4_000_000_000_000;
    fs::write(docs.path().join("one.txt"), "private").unwrap();
    fs::write(docs.path().join("two.txt"), "ok").unwrap();
    let (waiting, started) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    thread::scope(|scope| {
        let shared = &store;
        let first = scope.spawn(move || {
            shared.read("one", 0, until, |root, check| {
                root.read_checked("one.txt", check, || {
                    waiting.send(()).unwrap();
                    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
                })
            })
        });
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            store
                .read("two", 0, until, |root, check| root.read_checked(
                    "two.txt",
                    check,
                    || {}
                ))
                .unwrap(),
            b"ok"
        );
        store
            .control(Action::Remove {
                id,
                chat: Some("one".into()),
            })
            .unwrap();
        release.send(()).unwrap();
        assert!(first.join().unwrap().is_err());
    });
    assert_eq!(handles.lock().unwrap().open.len(), 1);
    store.control(Action::Finish { run: "two".into() }).unwrap();
    assert!(handles.lock().unwrap().open.is_empty());
    let listed = store.control(Action::Folders { chat: None }).unwrap();
    assert_eq!(listed[0]["available"], true);
    assert!(handles.lock().unwrap().open.is_empty());
    let parent = docs.path().parent().unwrap();
    let moved = parent.join(Uuid::new_v4().to_string());
    fs::rename(docs.path(), &moved).unwrap();
    fs::rename(moved, docs.path()).unwrap();
}

#[test]
fn a_lost_key_blocks_only_attached_chats_until_an_explicit_reset() {
    let top = tempfile::tempdir().unwrap();
    let handles = Mutex::new(Handles::default());
    let no_store = SealedValues::new(top.path().into(), || None);
    let mut store = Store {
        account: "a",
        values: &no_store,
        handles: &handles,
    };
    let list = |chat: &str| Action::Folders {
        chat: Some(chat.to_string()),
    };
    assert_eq!(
        store.control(list("plain")).unwrap(),
        json!({"blocked":"noKeyStore","attached":false})
    );
    assert!(store.control(Action::StartOver).is_err());
    let first = sealed(top.path());
    store.values = &first;
    let picked = handles
        .lock()
        .unwrap()
        .choose("a".into(), top.path().into())
        .unwrap();
    let id = picked["id"].as_str().unwrap().to_owned();
    store
        .control(Action::Allow {
            scope: Scope::Read,
            id,
            chat: "bound".into(),
        })
        .unwrap();
    assert!(store.control(Action::StartOver).is_err());
    let lost = sealed(top.path());
    store.values = &lost;
    assert_eq!(
        store.control(list("bound")).unwrap(),
        json!({"blocked":"lostKey","attached":true})
    );
    assert_eq!(
        store.control(list("plain")).unwrap(),
        json!({"blocked":"lostKey","attached":false})
    );
    store.control(Action::StartOver).unwrap();
    assert_eq!(store.control(list("bound")).unwrap(), json!([]));
}

#[cfg(target_os = "linux")]
#[test]
fn a_non_unicode_parent_fails_without_poisoning_the_picker() {
    use std::os::unix::ffi::OsStrExt;
    let top = tempfile::tempdir().unwrap();
    let dir = top
        .path()
        .join(std::ffi::OsStr::from_bytes(b"bad\xff"))
        .join("Reports");
    fs::create_dir_all(&dir).unwrap();
    let handles = Mutex::new(Handles::default());
    assert!(handles.lock().unwrap().choose("a".into(), dir).is_err());
    assert!(handles
        .lock()
        .unwrap()
        .choose("a".into(), top.path().into())
        .is_ok());
}

#[test]
fn changed_device_needs_a_new_pick_and_never_transfers_an_existing_run() {
    let top = tempfile::tempdir().unwrap();
    let docs = tempfile::tempdir().unwrap();
    let values = sealed(top.path());
    let handles = Mutex::new(Handles::default());
    let store = Store {
        account: "a",
        values: &values,
        handles: &handles,
    };
    let allow = || {
        let picked = handles
            .lock()
            .unwrap()
            .choose("a".into(), docs.path().into())
            .unwrap();
        let id = picked["id"].as_str().unwrap().to_owned();
        store
            .control(Action::Allow {
                scope: Scope::Read,
                id: id.clone(),
                chat: "one".into(),
            })
            .unwrap();
        id
    };
    let begin = |run: &str| Action::Begin {
        create: false,
        moving: false,
        edit: false,
        folders: None,
        chat: "one".into(),
        run: run.into(),
    };
    let first = allow();
    store.control(begin("old")).unwrap();
    let place = "chat folders.a";
    let mut saved = serde_json::to_value(Permissions::load(&values, place).unwrap()).unwrap();
    let device = &mut saved["grants"][0]["identity"]["device"];
    *device = json!(device.as_u64().unwrap().wrapping_add(1));
    values
        .set(place, "permissions", &saved.to_string())
        .unwrap();
    assert!(store.control(begin("new")).is_err());
    assert_eq!(
        store.control(Action::Folders { chat: None }).unwrap()[0]["available"],
        false
    );
    assert_ne!(allow(), first);
    let saved = Permissions::load(&values, place).unwrap();
    assert!(saved.runs.is_empty());
    assert_eq!(saved.grants.len(), 1);
    assert!(store.control(begin("new")).is_ok());
}

#[cfg(windows)]
#[test]
fn junctions_hard_links_and_alternate_streams_are_not_documents() {
    let top = tempfile::tempdir().unwrap();
    let child = top.path().join("reports");
    fs::create_dir(&child).unwrap();
    fs::write(top.path().join("secret.txt"), "outside").unwrap();
    fs::hard_link(top.path().join("secret.txt"), child.join("hard.txt")).unwrap();
    fs::write(child.join("plain.txt"), "plain").unwrap();
    fs::write(child.join("plain.txt:hidden.txt"), "hidden").unwrap();
    assert!(std::process::Command::new("cmd.exe")
        .current_dir(&child)
        .args(["/D", "/C", "mklink", "/J", "junction", ".."])
        .status()
        .unwrap()
        .success());
    let root = Root::open(&child).unwrap();
    assert_eq!(root.list("", Some(""), false).unwrap().paths, ["plain.txt"]);
    assert_eq!(root.read("plain.txt", || {}).unwrap(), b"plain");
    for path in [
        "junction/secret.txt",
        "hard.txt",
        "plain.txt:hidden.txt",
        "plain.txt::$DATA",
    ] {
        assert!(root.read(path, || {}).is_err(), "{path}");
    }
}

#[test]
fn begin_preserves_the_ordered_folders_at_send_and_cannot_broaden_on_retry() {
    let top = tempfile::tempdir().unwrap();
    let values = sealed(top.path());
    let handles = Mutex::new(Handles::default());
    let store = Store {
        account: "a",
        values: &values,
        handles: &handles,
    };
    let attach = |name: &str, chat: &str| {
        let path = top.path().join(name);
        fs::create_dir(&path).unwrap();
        let picked = handles.lock().unwrap().choose("a".into(), path).unwrap();
        let id = picked["id"].as_str().unwrap().to_owned();
        store
            .control(Action::Allow {
                scope: Scope::Read,
                id: id.clone(),
                chat: chat.into(),
            })
            .unwrap();
        id
    };
    let a = attach("a", "chat");
    let b = attach("b", "chat");
    let extra = attach("later", "chat");
    let other = attach("other", "elsewhere");
    let begin = |run: &str, folders: Vec<&str>| {
        let action = serde_json::from_value(
            json!({"action":"begin","chat":"chat","run":run,"folders":folders}),
        )
        .unwrap();
        store.control(action)
    };
    for ids in [vec![], vec![&a, &a], vec![&a, &other]] {
        assert!(begin("bad", ids.into_iter().map(String::as_str).collect()).is_err());
    }
    let first = begin("r", vec![&b, &a]).unwrap();
    assert_eq!(first["names"], json!(["b", "a"]));
    assert_eq!(begin("r", vec![&b, &a]).unwrap(), first);
    assert!(begin("r", vec![&a, &b]).is_err());
    assert!(begin("r", vec![&b, &a, &extra]).is_err());
    let saved = Permissions::load(&values, "chat folders.a").unwrap();
    assert_eq!(saved.grant("r", 0, 4_000_000_000_000).unwrap().id, b);
    assert!(saved.grant("r", 2, 4_000_000_000_000).is_err());
    assert!(!handles.lock().unwrap().open.contains_key(&extra));
    store
        .control(Action::Remove {
            id: a.clone(),
            chat: Some("chat".into()),
        })
        .unwrap();
    assert!(begin("later", vec![&b, &a]).is_err());
}

#[cfg(feature = "folder-create")]
mod creation;

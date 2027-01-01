//! The service and a device of database/rehearse/run.sh. Everything here is as in production
//! but the gateway, the sign-in and the secure hardware.

use std::collections::HashSet;
use std::io::Write;

use chat_service::{DatabaseSettings, Timing, connect_to};

use crate::*;

/// Runs the service with the database that the file SETTINGS names, and starts it anew when the
/// file changes, as an operator does after a switch. Meanwhile a device saves messages without
/// a pause, and notes in NOTES each that was answered as saved. What fails it sends again, as
/// it is, as the apps do. When the file END is there, it reads everything back.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "started by database/rehearse/run.sh"]
async fn saves_without_a_pause() {
    let var = |name| std::env::var(name).unwrap();
    let (settings, end) = (var("SETTINGS"), var("END"));
    let notes = std::fs::File::create(var("NOTES")).unwrap();
    let notes = Arc::new(std::sync::Mutex::new((
        notes,
        HashSet::new(),
        std::time::Instant::now(),
    )));
    let upstream = upstream().await;
    let mut device: Option<Device> = None;
    let mut waiting = Vec::new();
    loop {
        let now = std::fs::read_to_string(&settings).unwrap();
        let at: DatabaseSettings = serde_json::from_str(&now).unwrap();
        let database = connect_to(&at, &var("DATABASE_PASSWORD")).await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let mut config = config(address, &upstream, Timing::default());
        config.identity = Some(at.identity);
        // With threads of its own, so that nothing of it is left when it ends.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();
        let started = runtime.spawn(async move {
            let instance = chat_service::start(config, database).await?;
            tokio::spawn(chat_service::serve(listener, instance));
            Ok::<_, chat_service::StartError>(())
        });
        match started.await.unwrap() {
            Ok(()) => {}
            Err(error) => {
                runtime.shutdown_background();
                println!("the service does not start: {error}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        println!("the service runs on timeline {}", now.trim());
        let here = match &device {
            Some(device) => device.at(address).await,
            None => {
                let somebody = format!("sk-{}", Uuid::new_v4());
                let new = Device::new(address, "redpill", &somebody).await;
                new.make_vault().await;
                new
            }
        };
        device = Some(here.clone());
        // What was not answered before the service ended goes first.
        let (give_back, mut given_back) = tokio::sync::mpsc::unbounded_channel();
        let mut writers = Vec::new();
        for _ in 0..3 {
            let (here, notes, give_back) = (here.clone(), notes.clone(), give_back.clone());
            let mut next: Option<(String, Value)> = waiting.pop();
            writers.push(tokio::spawn(async move {
                let chat = ChatOnDevice::new(&here);
                let mut made = false;
                loop {
                    if !made {
                        made = here.put(&chat.path(), &chat.created()).await.status == 204;
                        continue;
                    }
                    let (path, body) = next.take().unwrap_or_else(|| {
                        let id = Uuid::now_v7();
                        let sealed = chat.seal(id, 1, &json!({ "text": words(200) }));
                        let path = format!("{}/records/{id}", chat.path());
                        (path, json!({ "revision": 1, "ciphertext": sealed }))
                    });
                    let _ = give_back.send((path.clone(), body.clone()));
                    let answer = here.put(&path, &body).await;
                    let saved = match answer.status {
                        204 => true,
                        // It is there already, from a try whose answer never came.
                        409 => {
                            let current = answer.json().await["current"].clone();
                            current["revision"] == 1 && current["ciphertext"] == body["ciphertext"]
                        }
                        _ => false,
                    };
                    if saved {
                        let id = path.rsplit('/').next().unwrap().to_owned();
                        let mut notes = notes.lock().unwrap();
                        let pause = notes.2.elapsed();
                        if pause > Duration::from_secs(2) && !notes.1.is_empty() {
                            println!("nothing was saved for {} s", pause.as_secs());
                        }
                        notes.2 = std::time::Instant::now();
                        writeln!(notes.0, "{id}").unwrap();
                        notes.1.insert(id);
                    } else {
                        next = Some((path, body));
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                }
            }));
        }
        while std::fs::read_to_string(&settings).unwrap() == now
            && !std::path::Path::new(&end).exists()
        {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        for writer in writers {
            writer.abort();
            let _ = writer.await;
        }
        drop(give_back);
        let known = notes.lock().unwrap().1.clone();
        let mut open: std::collections::HashMap<String, Value> = waiting.drain(..).collect();
        while let Ok((path, body)) = given_back.try_recv() {
            open.insert(path, body);
        }
        open.retain(|path, _| !known.contains(path.rsplit('/').next().unwrap()));
        waiting.extend(open);
        if std::path::Path::new(&end).exists() {
            let mut there = HashSet::new();
            let mut query = "after=0".to_owned();
            loop {
                let page = here.changes(&query).await;
                for record in page["records"].as_array().unwrap() {
                    there.insert(record["id"].as_str().unwrap().to_owned());
                }
                if page["more"] == false {
                    break;
                }
                query = format!("after={}&whole=true", page["cursor"]);
            }
            let missing = known.difference(&there).count();
            println!(
                "{} saves were answered, {missing} of them are missing",
                known.len()
            );
            runtime.shutdown_background();
            assert!(missing == 0 && !known.is_empty());
            return;
        }
        runtime.shutdown_background();
    }
}

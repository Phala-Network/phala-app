//! Reads aloud on a Mac. It has no harness, as the voices need the main thread to run.

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
fn main() {
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRunLoopRun();
    }
    std::thread::spawn(|| {
        let passed = std::panic::catch_unwind(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .unwrap()
                .block_on(reads_aloud())
        });
        std::process::exit(i32::from(passed.is_err()));
    });
    // SAFETY: this is the main thread. The process ends with the test.
    unsafe { CFRunLoopRun() }
}

#[cfg(target_os = "macos")]
async fn reads_aloud() {
    use apple_speech::voices::{languages, set_speed, speak, stop};
    use std::time::{Duration, Instant};
    use tokio::time::{sleep, timeout};

    let tags = languages().await;
    println!("languages: {tags:?}");
    assert!(tags.iter().any(|tag| tag == "en-US"));

    let limit = Duration::from_secs(60);
    let started = Instant::now();
    let list = r#"[{"text":"The weather is nice today.","language":"en"},{"text":"And tomorrow.","language":"en"}]"#;
    timeout(limit, speak(list)).await.unwrap().unwrap();
    let whole = started.elapsed();
    println!("read in {whole:?}");
    assert!(whole > Duration::from_secs(1), "{whole:?}");

    let sentences = r#"[{"text":"The weather is nice today, and it will be nice tomorrow, too. We go to the sea in the morning and come back late.","language":"en"}]"#;
    let mut times = Vec::new();
    for speed in [1.0, 2.0, 0.75] {
        set_speed(speed);
        let started = Instant::now();
        timeout(limit, speak(sentences)).await.unwrap().unwrap();
        times.push(started.elapsed().as_secs_f32());
    }
    println!("read at 1, 2 and 0.75 in {times:?}");
    assert!((1.5..2.6).contains(&(times[0] / times[1])), "{times:?}");
    assert!((0.6..0.95).contains(&(times[0] / times[2])), "{times:?}");
    set_speed(1.0);

    let long = format!(
        r#"[{{"text":"{}","language":"en"}}]"#,
        "A long sentence. ".repeat(100)
    );
    let reading = speak(&long);
    sleep(Duration::from_secs(1)).await;
    let stopped = Instant::now();
    stop();
    timeout(limit, reading).await.unwrap().unwrap();
    assert!(stopped.elapsed() < Duration::from_secs(1));

    let unknown = speak(r#"[{"text":"nuqneH","language":"tlh"}]"#);
    assert!(timeout(limit, unknown).await.unwrap().is_err());
    println!("the voices work");
}

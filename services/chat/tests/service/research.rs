//! Deep research: a run that works through a plan.

use crate::*;

struct Researched {
    chat: ChatOnDevice,
    run: Uuid,
    reply: Uuid,
    start: Value,
}

/// A research in a chat of its own, not started yet.
fn planned(device: &Device, steps: &[&str]) -> Researched {
    let chat = ChatOnDevice::new(device);
    let (run, reply, mut start) = chat.first_run("researcher", "When is high tide?");
    start.as_object_mut().unwrap().remove("title");
    start["research"] = json!({ "steps": steps });
    Researched {
        chat,
        run,
        reply,
        start,
    }
}

impl Researched {
    /// Goes on with the reply as it is stored.
    async fn go_on(&mut self, device: &Device) {
        let revision = self.chat.stored(device, self.reply).await["revision"].clone();
        let store = &mut self.start["store"];
        store["new_chat"] = Value::Null;
        store["records"] = json!([]);
        store["reply"]["append"] = true.into();
        store["reply"]["base_revision"] = revision;
        self.run = Uuid::now_v7();
    }
}

fn of_type(reply: &Value, kind: &str) -> Vec<Value> {
    let parts = reply["parts"].as_array().unwrap().iter();
    parts.filter(|part| part["type"] == kind).cloned().collect()
}

async fn steer(device: &Device, run: Uuid, said: Value) -> u16 {
    let path = format!("/v1/runs/{run}/steer");
    let answer = device
        .send("POST", &path, said.to_string().as_bytes())
        .await;
    answer.status
}

#[sqlx::test(migrations = false)]
async fn a_research_reads_its_sources_and_reports(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let features = device.get("/v1/features").await.json().await;
    assert_eq!(
        features["research"],
        json!({ "stepsPerDay": 18, "maxSteps": 6 })
    );
    let research = planned(&device, &["spring tides", "neap tides"]);
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;

    // Every query is there, and what was found has no number until it is read.
    let searches = of_type(&reply, "search");
    assert_eq!(searches.len(), 2);
    assert_eq!(searches[0]["query"], "spring tides");
    assert_eq!(searches[0]["sources"], json!([]));
    let found = &searches[0]["results"][0];
    assert_eq!(
        *found,
        json!({ "url": "https://example.com/1/tides", "title": "Tide tables" })
    );
    assert_eq!(searches[0]["results"].as_array().unwrap().len(), 2);
    let steps = of_type(&reply, "step");
    assert_eq!(
        steps[0],
        json!({ "type": "step", "index": 0, "title": "spring tides",
        "notes": "On spring tides: high at noon【1†L2】." })
    );
    assert_eq!(steps[1]["notes"], "On neap tides: high at noon【2†L2】.");

    // The report names what was read, in its own words, and nothing else.
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
    let pages = of_type(&reply, "page");
    assert_eq!(pages.len(), 2);
    assert_eq!(
        pages[0]["passages"],
        json!([{ "start": 7, "text": "High at noon." }])
    );
    assert_eq!(
        (&pages[1]["read"]["n"], pages[1].get("passages")),
        (&json!(2), None)
    );
    assert_eq!(reply["status"], "done");
    let responses = reply["responses"].as_array().unwrap();
    assert_eq!(responses.len(), 7);
    assert!(
        responses
            .iter()
            .all(|one| one["receipt"].is_object() && one["usage"].is_object())
    );

    {
        let calls = upstream.calls.lock().unwrap();
        // A step begins with the notes of those before, not with their pages.
        let begins = calls.replies[3]["messages"].as_array().unwrap();
        assert_eq!(begins.len(), 2);
        let begins = begins[1]["content"].as_str().unwrap();
        assert!(begins.contains("On spring tides: high at noon") && !begins.contains("Low at six"));
        assert_eq!(calls.searches[0]["type"], "auto");
        assert_eq!(calls.pages[0]["text"]["maxCharacters"], 16 * 1024 + 1);
    }
    // None of it counts as a search.
    let counted: (i32, i32) =
        sqlx::query_as("select searches, research_steps from people where research_steps > 0")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(counted, (0, 2));
}

#[sqlx::test(migrations = false)]
async fn a_restart_loses_one_step_of_a_research_at_most(pool: PgPool) {
    let (upstream, home, device) = setup(&pool).await;
    let mut research = planned(&device, &["first", "slow", "third"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    until("the second step has read its page", || {
        upstream.calls.lock().unwrap().pages.len() == 2
    })
    .await;
    let before = research.chat.read(&device, research.reply).await;
    assert_eq!(
        of_type(&before, "step")[0]["notes"],
        "On first: high at noon【1†L2】."
    );
    drop(home);

    let home = Instance::start(&upstream, &pool).await;
    let device = device.at(home.address).await;
    sqlx::query("update runs set lease_until = now() - interval '1 second', state = 'interrupted'")
        .execute(&pool)
        .await
        .unwrap();
    research.go_on(&device).await;
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;
    let steps = of_type(&reply, "step");
    let titles: Vec<_> = steps.iter().map(|step| &step["title"]).collect();
    assert_eq!(titles, ["first", "slow", "slow", "third"]);
    assert!(steps[1].get("notes").is_none() && steps[3]["notes"].is_string());
    // The words of a page that the earlier run read are still known.
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
    assert_eq!(
        of_type(&reply, "page")[0]["passages"],
        json!([{ "start": 7, "text": "High at noon." }])
    );
    let searches = upstream.calls.lock().unwrap().searches.clone();
    let queries: Vec<_> = searches.iter().map(|search| &search["query"]).collect();
    assert_eq!(queries, ["first", "slow", "slow", "third"]);

    // Once all is known, going on writes the report anew, and not behind the old one.
    research.go_on(&device).await;
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
    assert_eq!(upstream.calls.lock().unwrap().searches.len(), 4);
}

#[sqlx::test(migrations = false)]
async fn a_chat_deleted_during_a_research_comes_back_with_what_it_found(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let mut research = planned(&device, &["first", "slow"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    until("the second step has read its page", || {
        upstream.calls.lock().unwrap().pages.len() == 2
    })
    .await;
    // The research may save in between.
    while device.delete_chat(research.chat.id).await.status != 204 {}
    assert_eq!(device.ended(research.run).await["state"], "stopped");
    let hidden = async || -> Vec<(i64, Vec<u8>)> {
        sqlx::query_as("select revision, ciphertext from records order by id")
            .fetch_all(&pool)
            .await
            .unwrap()
    };
    let was = hidden().await;
    // It is over for good, so another one may start, and nothing is written to the chat any more.
    let other = planned(&device, &["a"]);
    assert_eq!(device.run(other.run, &other.start).await["state"], "done");
    while device.delete_chat(other.chat.id).await.status != 204 {}
    assert!(was.iter().all(|one| !one.1.is_empty()));
    assert_eq!(hidden().await[..was.len()], was);

    let back = json!({ "chat": research.chat.id });
    assert_eq!(device.post_json("/v1/removed", &back).await.status, 204);
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(
        of_type(&reply, "step")[0]["notes"],
        "On first: high at noon【1†L2】."
    );
    research.go_on(&device).await;
    assert_eq!(
        device.run(research.run, &research.start).await["state"],
        "done"
    );
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
}

#[sqlx::test(migrations = false)]
async fn a_report_that_is_written_anew_can_be_brought_back(pool: PgPool) {
    let (_upstream, _home, device) = setup(&pool).await;
    let mut research = planned(&device, &["first"]);
    device.run(research.run, &research.start).await;
    let report = research.chat.stored(&device, research.reply).await;
    let removed = async || device.get("/v1/removed").await.json().await["records"].clone();
    assert_eq!(removed().await, json!([]), "no save in between");
    research.go_on(&device).await;
    device.run(research.run, &research.start).await;
    let removed = removed().await;
    assert_eq!(removed.as_array().unwrap().len(), 1);
    assert_eq!(removed[0]["ciphertext"], report["ciphertext"]);
}

#[sqlx::test(migrations = false)]
async fn a_research_is_steered_and_ended_by_its_owner(pool: PgPool) {
    let (upstream, home, device) = setup(&pool).await;
    let research = planned(&device, &["slow", "second", "third"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    let pages = |count: usize| {
        let calls = upstream.calls.clone();
        move || calls.lock().unwrap().pages.len() == count
    };
    until("the first step has read its page", pages(1)).await;
    // One at a time.
    let other = planned(&device, &["a"]);
    assert_eq!(device.put_run(other.run, &other.start).await.status, 409);
    let bob = Device::new(home.address, "redpill", "sk-bob").await;
    bob.make_vault().await;
    assert_eq!(steer(&bob, research.run, json!({ "text": "x" })).await, 404);
    assert_eq!(
        steer(&device, research.run, json!({ "text": " " })).await,
        400
    );
    assert_eq!(
        steer(&device, research.run, json!({ "text": "a".repeat(2001) })).await,
        400
    );
    assert_eq!(
        steer(&device, research.run, json!({ "text": "only in winter" })).await,
        204
    );
    until("the second step has read its page", pages(2)).await;
    assert_eq!(
        steer(&device, research.run, json!({ "finish": true })).await,
        204
    );
    assert_eq!(device.ended(research.run).await["state"], "done");
    assert_eq!(
        steer(&device, research.run, json!({ "finish": true })).await,
        404
    );
    assert_eq!(
        steer(&device, Uuid::now_v7(), json!({ "finish": true })).await,
        404
    );

    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(
        of_type(&reply, "steer"),
        [json!({ "type": "steer", "text": "only in winter" })]
    );
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
    let steps = of_type(&reply, "step");
    assert!(steps.len() == 2 || steps.len() == 3, "{}", steps.len());
    let calls = upstream.calls.lock().unwrap();
    let last = calls.replies.last().unwrap()["messages"]
        .as_array()
        .unwrap();
    let last = last.last().unwrap()["content"].as_str().unwrap();
    assert!(last.contains("only in winter"));
}

#[sqlx::test(migrations = false)]
async fn a_stop_ends_a_research_and_keeps_what_it_found(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let mut research = planned(&device, &["first", "slow"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    until("the second step has read its page", || {
        upstream.calls.lock().unwrap().pages.len() == 2
    })
    .await;
    let path = format!("/v1/runs/{}/cancel", research.run);
    let stopped = device.send("POST", &path, b"").await.json().await;
    assert_eq!(stopped["state"], "stopped");
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(
        (&reply["status"], text_of(&reply).as_str()),
        (&json!("stopped"), "")
    );
    assert_eq!(of_type(&reply, "page").len(), 2);
    research.go_on(&device).await;
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(text_of(&reply), "High at noon[1], they say.");
}

#[sqlx::test(migrations = false)]
async fn a_person_has_so_many_steps_a_day(pool: PgPool) {
    let upstream = upstream().await;
    let few = |config: &mut Config| config.search.as_mut().unwrap().research_steps = 3;
    let home = Instance::start_with(&upstream, &pool, few).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let first = planned(&device, &["a", "b"]);
    device.run(first.run, &first.start).await;
    // What is found before they are used up is enough for a report.
    let second = planned(&device, &["c", "d"]);
    device.run(second.run, &second.start).await;
    let reply = second.chat.read(&device, second.reply).await;
    assert_eq!(
        (of_type(&reply, "step").len(), &reply["status"]),
        (1, &json!("done"))
    );
    assert_eq!(outcome(&reply), json!([1, 2, "limit"]));
    // In another vault too.
    let other = device.with_other_vault([5; 32]);
    other.make_vault().await;
    let third = planned(&other, &["e"]);
    assert_eq!(other.put_run(third.run, &third.start).await.status, 201);
    let end = other.ended(third.run).await;
    assert_eq!(
        (&end["state"], &end["error"]),
        (&json!("failed"), &json!("researchLimit"))
    );
    assert_eq!(upstream.calls.lock().unwrap().searches.len(), 3);
}

#[sqlx::test(migrations = false)]
async fn a_research_has_its_conditions(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let refused = async |change: &dyn Fn(&mut Value)| {
        let mut research = planned(&device, &["a"]);
        change(&mut research.start);
        device.put_run(research.run, &research.start).await.status
    };
    assert_eq!(refused(&|start| start["search"] = true.into()).await, 400);
    assert_eq!(refused(&|start| start["title"] = true.into()).await, 400);
    assert_eq!(
        refused(&|start| start["kind"] = "compaction".into()).await,
        400
    );
    assert_eq!(
        refused(&|start| start["research"]["steps"] = json!([])).await,
        400
    );
    assert_eq!(
        refused(&|start| start["research"]["steps"] = json!(vec!["a"; 7])).await,
        400
    );
    let temporary = |start: &mut Value| {
        start.as_object_mut().unwrap().remove("store");
    };
    assert_eq!(refused(&temporary).await, 400);
    let without = |config: &mut Config| config.search = None;
    let without = Instance::start_with(&upstream, &pool, without).await;
    let elsewhere = device.at(without.address).await;
    let research = planned(&elsewhere, &["a"]);
    assert_eq!(
        elsewhere
            .put_run(research.run, &research.start)
            .await
            .status,
        400
    );

    // A page that the user linked can be read by its number, and a step that finds
    // nothing is one of the report.
    let mut research = planned(&device, &["nowhere"]);
    research.start["messages"][0]["content"] = "See https://example.com/tides".into();
    research.start["links"] = json!(["https://example.com/tides"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    let end = device.ended(research.run).await;
    // Without a page there is no report.
    assert_eq!(
        (&end["state"], &end["error"]),
        (&json!("failed"), &json!("nothingFound"))
    );
    let calls = upstream.calls.lock().unwrap();
    let about = calls.replies[0]["tools"][1]["function"]["description"]
        .as_str()
        .unwrap();
    assert!(about.ends_with("\n1. https://example.com/tides"));
}

#[sqlx::test(migrations = false)]
async fn a_full_plan_fits_a_reply(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let titles: Vec<_> = (1..=6).map(|n| format!("deep {n}")).collect();
    let titles: Vec<_> = titles.iter().map(String::as_str).collect();
    let research = planned(&device, &titles);
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;
    // With receipts of 3 KiB for each call it would fit as well.
    let length = reply.to_string().len();
    let calls = reply["responses"].as_array().unwrap().len();
    assert!(length + calls * 3 * 1024 < 864 * 1024, "{length} {calls}");
    let steps = of_type(&reply, "step");
    assert_eq!(
        steps
            .iter()
            .filter(|step| step["notes"].is_string())
            .count(),
        6
    );
    assert_eq!(upstream.calls.lock().unwrap().pages.len(), 24);
    assert_eq!(
        (&reply["status"], outcome(&reply)),
        (&json!("done"), json!([6, 6, null]))
    );
}

/// Why the research of this reply ended, and after how many of its steps.
fn outcome(reply: &Value) -> Value {
    let [outcome] = &of_type(reply, "outcome")[..] else {
        panic!("one outcome")
    };
    json!([outcome["done"], outcome["of"], outcome["reason"]])
}

#[sqlx::test(migrations = false)]
async fn a_report_rests_on_pages_and_says_how_far_it_came(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let research = planned(&device, &["silent one", "tides"]);
    device.run(research.run, &research.start).await;
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(outcome(&reply), json!([1, 2, "empty"]));
    assert!(of_type(&reply, "step")[0].get("notes").is_none());

    // Nor is there one where a page was read and nothing noted.
    let mute = planned(&device, &["mute"]);
    assert_eq!(device.put_run(mute.run, &mute.start).await.status, 201);
    assert_eq!(device.ended(mute.run).await["error"], "nothingFound");
    let reply = mute.chat.read(&device, mute.reply).await;
    assert_eq!(
        (of_type(&reply, "page").len(), text_of(&reply).as_str()),
        (1, "")
    );

    let silent = planned(&device, &["silent one", "silent two"]);
    assert_eq!(device.put_run(silent.run, &silent.start).await.status, 201);
    assert_eq!(device.ended(silent.run).await["error"], "nothingFound");
    let reply = silent.chat.read(&device, silent.reply).await;
    assert_eq!(text_of(&reply), "");
    let asked = upstream.calls.lock().unwrap().replies.clone();
    let reports = asked.iter().filter(|call| {
        let last = call["messages"].as_array().unwrap().last().unwrap();
        last["content"]
            .as_str()
            .unwrap()
            .starts_with("The research is over")
    });
    assert_eq!(reports.count(), 1);
}

#[sqlx::test(migrations = false)]
async fn what_the_user_adds_in_the_last_step_counts_for_the_report(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let research = planned(&device, &["slow"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    // Its last call is under way.
    until("the notes are being written", || {
        upstream.calls.lock().unwrap().replies.len() == 3
    })
    .await;
    assert_eq!(
        steer(&device, research.run, json!({ "text": "only in winter" })).await,
        204
    );
    assert_eq!(device.ended(research.run).await["state"], "done");
    let reply = research.chat.read(&device, research.reply).await;
    assert_eq!(of_type(&reply, "steer")[0]["text"], "only in winter");
    assert_eq!(outcome(&reply), json!([1, 1, null]));
    let calls = upstream.calls.lock().unwrap();
    let report = calls.replies.last().unwrap()["messages"].to_string();
    assert!(report.contains("The research is over") && report.contains("only in winter"));
}

#[sqlx::test(migrations = false)]
async fn the_bin_stops_a_research(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let research = planned(&device, &["slow", "second"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        201
    );
    until("the notes are being written", || {
        upstream.calls.lock().unwrap().replies.len() == 3
    })
    .await;
    let bin = format!("/v1/chats/{}/bin", research.chat.id);
    assert_eq!(device.send("PUT", &bin, b"").await.status, 200);
    assert_eq!(device.ended(research.run).await["state"], "stopped");
    let calls = upstream.calls.lock().unwrap();
    assert_eq!((calls.searches.len(), calls.replies.len()), (1, 3));
}

#[sqlx::test(migrations = false)]
async fn without_links_search_and_research_still_work(pool: PgPool) {
    let upstream = upstream().await;
    let off = |config: &mut Config| config.search.as_mut().unwrap().links = false;
    let home = Instance::start_with(&upstream, &pool, off).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let features = device.get("/v1/features").await.json().await;
    assert_eq!(features["search"]["links"], false);
    assert!(features["research"].is_object());

    let research = planned(&device, &["spring tides"]);
    let chat = ChatOnDevice::new(&device);
    let (run, _, mut start) = chat.first_run("curious", "When is high tide?");
    start["search"] = true.into();
    for (id, mut start) in [(run, start), (research.run, research.start)] {
        start["messages"][0]["content"] = "See https://example.com/tides".into();
        start["links"] = json!(["https://example.com/tides"]);
        assert_eq!(device.put_run(id, &start).await.status, 400);
        start.as_object_mut().unwrap().remove("links");
        assert_eq!(device.put_run(id, &start).await.status, 201);
        assert_eq!(device.ended(id).await["state"], "done");
    }
}

#[sqlx::test(migrations = false)]
async fn without_steps_a_day_there_is_no_research(pool: PgPool) {
    let upstream = upstream().await;
    let off = |config: &mut Config| config.search.as_mut().unwrap().research_steps = 0;
    let home = Instance::start_with(&upstream, &pool, off).await;
    let device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let features = device.get("/v1/features").await.json().await;
    assert!(features.get("research").is_none() && features["search"].is_object());
    let research = planned(&device, &["a"]);
    assert_eq!(
        device.put_run(research.run, &research.start).await.status,
        400
    );
}

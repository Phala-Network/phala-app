//! Summaries of the earlier messages of a long chat.

use crate::*;

/// A chat with a question and its finished reply, as the device has read it.
pub struct Answered {
    pub chat: ChatOnDevice,
    pub run: Uuid,
    pub question: Uuid,
    pub reply: Uuid,
    pub read_to: i64,
}

impl Answered {
    pub async fn new(device: &Device) -> Self {
        let chat = ChatOnDevice::new(device);
        let (run, reply, start) = chat.first_run("quick", "Hello");
        let started = device.put_run(run, &start).await;
        assert_eq!(started.status, 201);
        assert_eq!(device.ended(run).await["state"], "done");
        let question = start["store"]["records"][0]["id"].as_str().unwrap();
        Self {
            question: question.parse().unwrap(),
            read_to: cursor(device).await,
            chat,
            run,
            reply,
        }
    }

    /// A run that summarises both messages.
    pub fn compaction(&self, model: &str) -> (Uuid, Uuid, Value) {
        let (run, record, mut start) = self.chat.first_run(model, "Hello");
        start["kind"] = "compaction".into();
        start["messages"] = json!([
            { "role": "user", "content": "Hello" },
            { "role": "assistant", "content": words(5) },
        ]);
        start.as_object_mut().unwrap().remove("title");
        start["store"]["records"] = json!([]);
        start["store"]["reply"]["parent_id"] = json!(self.reply);
        start["store"]["read_to"] = self.read_to.into();
        start["store"]["new_chat"] = Value::Null;
        (run, record, start)
    }
}

pub async fn cursor(device: &Device) -> i64 {
    device.changes("after=0").await["cursor"].as_i64().unwrap()
}

async fn refusal(device: &Device, start: &Value) -> String {
    let path = format!("/v1/runs/{}", Uuid::now_v7());
    let refused = device.put(&path, start).await.json().await;
    refused["error"]["kind"].as_str().unwrap().to_owned()
}

#[sqlx::test(migrations = false)]
async fn a_long_chat_is_summarised_while_the_user_goes_on(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let (run, record, start) = answered.compaction("slow");
    let path = format!("/v1/runs/{run}");
    let started = device.put(&path, &start).await.json().await;
    assert_eq!(started["kind"], "compaction");
    device.follow(run, 0).await.event().await.unwrap();

    // One of each kind at a time.
    assert_eq!(refusal(&device, &start).await, "busy");
    let (next, _, mut question) = answered.chat.first_run("quick", "And then?");
    question["store"]["new_chat"] = Value::Null;
    let path = format!("/v1/runs/{next}");
    assert_eq!(device.put(&path, &question).await.status, 201);
    assert_eq!(device.ended(next).await["kind"], "reply");
    assert_eq!(device.ended(run).await["state"], "done");

    let summary = answered.chat.read(&device, record).await;
    assert_eq!(summary["role"], "compaction");
    assert_eq!(summary["parentId"], json!(answered.reply));
    assert_eq!(summary["status"], "done");
    assert_eq!(text_of(&summary), words(100));
    assert!(summary["responses"][0]["receipt"].is_object());
    // The model is asked to summarise after everything the client sent.
    let calls = upstream.calls.lock().unwrap().replies.clone();
    let asked = calls.iter().find(|call| call["model"] == "slow").unwrap();
    let asked = asked["messages"].as_array().unwrap();
    assert_eq!(asked[..2], start["messages"].as_array().unwrap()[..]);
    assert_eq!((asked.len(), &asked[2]["role"]), (3, &json!("user")));
    // The model server still has the chat's beginning.
    let keys = calls.iter().map(|call| &call["prompt_cache_key"]);
    assert_eq!(keys.collect::<std::collections::HashSet<_>>().len(), 1);

    // A summary is no reply, and is not written anew.
    question["store"]["records"] = json!([]);
    question["store"]["reply"]["record_id"] = json!(record);
    let revision = answered.chat.stored(&device, record).await["revision"].clone();
    question["store"]["reply"]["base_revision"] = revision;
    assert_eq!(refusal(&device, &question).await, "invalidRequest");
}

#[sqlx::test(migrations = false)]
async fn a_compaction_is_refused_unless_it_is_whole_and_known(pool: PgPool) {
    let (upstream, _home, device) = setup(&pool).await;
    let answered = Answered::new(&device).await;
    let (_, _, start) = answered.compaction("quick");
    let calls = replies(&upstream);
    let changes: [(&str, Value); 7] = [
        ("/kind", json!("later")),
        ("/title", json!(true)),
        ("/reasoning", json!({ "effort": "high" })),
        ("/parts", json!([])),
        ("/store/read_to", Value::Null),
        ("/store/reply/append", json!(true)),
        ("/store/reply/base_revision", json!(1)),
    ];
    for (member, value) in changes {
        let mut start = start.clone();
        let (parent, name) = member.rsplit_once('/').unwrap();
        start.pointer_mut(parent).unwrap()[name] = value;
        assert_eq!(refusal(&device, &start).await, "invalidRequest", "{member}");
    }
    assert_eq!(replies(&upstream), calls);
}

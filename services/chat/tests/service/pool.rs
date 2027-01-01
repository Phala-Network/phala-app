//! The service and the program that makes its computers (`services/computer-pool`) on
//! one database, while both go to another release of the computer and back. The
//! platform and the computers are stand-ins.

use std::collections::BTreeMap;
use std::sync::Mutex;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use common::computer::{Computer, Fault};
use computer_pool::{Address, Machine, Platform, Pool, Settings, Timing};

use crate::computer::{Files, command, outcomes, with_release};
use crate::*;

#[allow(dead_code, unused_imports)]
#[path = "../../../computer-pool/src/lib.rs"]
mod computer_pool;

const APP: &str = "0123456789abcdef0123456789abcdef01234567";
const TEMPLATE: &str = "11111111-1111-4111-8111-111111111111";
/// The two releases: the program that the computer runs.
const RELEASES: [&str; 2] = ["computer", "other"];

fn compose(program: &str) -> String {
    hex::encode(Sha256::digest(program))
}

/// A machine as the platform lists it, with the computer that it is.
type Listed = (Value, Option<Computer>);

/// Every machine by its UUID.
#[derive(Clone, Default)]
struct Cloud(Arc<Mutex<BTreeMap<String, Listed>>>);

impl Cloud {
    async fn start() -> (Self, String) {
        let cloud = Self::default();
        cloud.add(TEMPLATE, "template", &compose("computer"), None);
        let routes = Router::new()
            .route("/apps/{app}/cvms", get(list))
            .route("/apps/{app}/instances", post(make))
            .route("/cvms/{uuid}", get(find).delete(remove))
            .with_state(cloud.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let root = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        (cloud, root)
    }

    fn add(&self, uuid: &str, name: &str, release: &str, computer: Option<Computer>) -> Value {
        let machine = json!({
            "id": uuid, "name": name, "app_id": APP, "vm_uuid": uuid, "instance_id": uuid,
            "status": "running", "compose_hash": release, "gateway": {},
        });
        let mut machines = self.0.lock().unwrap();
        machines.insert(uuid.to_owned(), (machine.clone(), computer));
        machine
    }

    fn address(&self) -> Address {
        let cloud = self.clone();
        Box::new(move |machine: &Machine| {
            let machines = cloud.0.lock().unwrap();
            let (_, computer) = machines.get(machine.vm_uuid.as_ref()?)?;
            Some(computer.as_ref()?.address.to_string())
        })
    }

    /// Those that there are, without the template.
    fn computers(&self) -> Vec<Computer> {
        let machines = self.0.lock().unwrap();
        machines
            .values()
            .filter_map(|(_, computer)| computer.clone())
            .collect()
    }

    /// Every one that somebody has had switches itself off, as after three minutes.
    fn off(&self, used: &str) {
        for (machine, computer) in self.0.lock().unwrap().values_mut() {
            if let Some(computer) = computer
                && computer.address.to_string() == used
            {
                computer.destroy();
                machine["status"] = "stopped".into();
            }
        }
    }
}

async fn list(State(cloud): State<Cloud>) -> Json<Vec<Value>> {
    let machines = cloud.0.lock().unwrap();
    Json(machines.values().map(|(one, _)| one.clone()).collect())
}

async fn find(State(cloud): State<Cloud>, Path(uuid): Path<String>) -> Response {
    match cloud.0.lock().unwrap().get(&uuid) {
        Some((machine, _)) => Json(machine.clone()).into_response(),
        None => {
            let gone = json!({ "detail": { "error_code": "ERR-03-001", "message": "" } });
            (StatusCode::NOT_FOUND, Json(gone)).into_response()
        }
    }
}

async fn make(State(cloud): State<Cloud>, Json(wish): Json<Value>) -> Json<Value> {
    let release = wish["compose_hash"].as_str().unwrap();
    let fault = match release == compose("other") {
        true => Fault::OtherRelease,
        false => Fault::None,
    };
    let computer = Computer::blank(fault).await;
    let (uuid, name) = (Uuid::new_v4().to_string(), wish["name"].as_str().unwrap());
    Json(cloud.add(&uuid, name, release, Some(computer)))
}

async fn remove(State(cloud): State<Cloud>, Path(uuid): Path<String>) -> StatusCode {
    if let Some((_, Some(computer))) = cloud.0.lock().unwrap().remove(&uuid) {
        computer.destroy();
    }
    StatusCode::NO_CONTENT
}

struct Keeper {
    root: String,
    cloud: Cloud,
    pool: PgPool,
}

impl Keeper {
    /// The program with these settings, until its work is done. It ends then, as it does
    /// for new settings.
    async fn work(&self, release: &str, ready: usize) {
        let settings = Settings {
            app: APP.into(),
            template: TEMPLATE.into(),
            release: compose(release),
            name: "trial".into(),
            ready,
            max: 3,
            dollars_per_day: 5.0,
            dollars_per_hour: 0.12,
        };
        let mut keeper = loop {
            let platform = Platform::new(&self.root, "key", APP).unwrap();
            let way = (
                computer_pool::visitor().build().unwrap(),
                self.cloud.address(),
            );
            let database = self.pool.acquire().await.unwrap().detach();
            let keeper = Pool::new(settings.clone(), Timing::default(), platform, way, database);
            if let Some(keeper) = keeper.await.unwrap() {
                break keeper;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        for _ in 0..4 {
            keeper.round().await.unwrap();
        }
    }

    /// The addresses that the chat service has, and how many machines were no good.
    async fn state(&self) -> (Vec<String>, i64) {
        let known = sqlx::query_scalar("select address from computers order by address");
        let bad =
            sqlx::query_scalar("select count(*) from pool_machines where failed_at is not null");
        (
            known.fetch_all(&self.pool).await.unwrap(),
            bad.fetch_one(&self.pool).await.unwrap(),
        )
    }
}

async fn chat(upstream: &Upstream, pool: &PgPool, release: &'static str) -> Instance {
    let change = |config: &mut Config| with_release(config, release);
    Instance::start_with(upstream, pool, change).await
}

#[sqlx::test(migrations = false)]
async fn the_computers_go_to_another_release_and_back(pool: PgPool) {
    let upstream = upstream().await;
    let (cloud, root) = Cloud::start().await;
    let mut home = chat(&upstream, &pool, RELEASES[0]).await;
    let mut device = Device::new(home.address, "redpill", "sk-alice").await;
    device.make_vault().await;
    let files = Files::new(&device).await;
    let keeper = Keeper {
        root,
        cloud: cloud.clone(),
        pool: pool.clone(),
    };
    keeper.work(RELEASES[0], 1).await;
    let reply = files.work(&device, &json!([command("put a 0")])).await;
    assert_eq!(outcomes(&reply), ["output-available"]);

    // As the README says: drain, switch both, fill, and see that one is accepted.
    for (at, release) in [(1, RELEASES[1]), (2, RELEASES[0])] {
        let before = RELEASES[2 - at];
        let used = sqlx::query_scalar("select address from computers where vault_id is not null");
        let used: String = used.fetch_one(&pool).await.unwrap();
        // Blank ones go at once, and the one of a person with its own end.
        keeper.work(before, 1).await;
        assert_eq!(cloud.computers().len(), 2);
        keeper.work(before, 0).await;
        assert_eq!(keeper.state().await, (vec![used.clone()], 0));
        cloud.off(&used);
        keeper.work(before, 0).await;
        assert_eq!(keeper.state().await, (vec![], 0));
        assert!(cloud.computers().is_empty());

        drop(home);
        home = chat(&upstream, &pool, release).await;
        device = device.at(home.address).await;
        keeper.work(release, 1).await;
        let steps = json!([command("cat a"), command(&format!("put a {at}"))]);
        let reply = files.work(&device, &steps).await;
        let was = (at - 1).to_string();
        assert_eq!(outcomes(&reply), [was.as_str(), "output-available"]);
        assert_eq!(keeper.state().await.1, 0);
    }

    // Without all that, the computers alone go to the other release. What the service
    // refuses is no reason to make more and more.
    let used = keeper.state().await.0.remove(0);
    cloud.off(&used);
    keeper.work(RELEASES[1], 3).await;
    let blank = cloud.computers();
    assert_eq!(blank.len(), 3);
    let reply = files.work(&device, &json!([command("cat a")])).await;
    assert_eq!(outcomes(&reply), ["noneFree"]);
    assert_eq!(keeper.state().await, (vec![], 3));
    assert!(
        blank
            .iter()
            .all(|one| !one.inside.lock().unwrap().knows_secret)
    );
    keeper.work(RELEASES[1], 3).await;
    assert!(cloud.computers().is_empty());
}

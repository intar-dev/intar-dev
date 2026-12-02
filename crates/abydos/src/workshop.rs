//! What a host holds for one workshop: the course it prepared, who joined,
//! and each attendee's run. It answers in the shapes of intar's own desktop
//! channel (`subspace::contract`), so an attendee's app talks to the host as
//! it would to intar. Nothing here does I/O; [`crate::host`] serves it.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use intar_contracts::bridge_v9::{CheckStatus, VmStateV3};
use ring::rand::{SecureRandom as _, SystemRandom};
use serde::{Deserialize, Serialize};
use subspace::contract::{
    CatalogCourseV1, CatalogLectureV1, LocalCatalogV1, LocalLectureAnswerV1, LocalLectureV1,
    LocalRunCheckV1, LocalRunHintV1, LocalRunLearningV1, LocalRunMachineV1, LocalRunSolutionV1,
    LocalRunV1, SUBSPACE_PROTOCOL_VERSION, WorkshopBundleV1, WorkshopLabV1,
};

/// How long an access token lasts; the app refreshes it with its refresh token.
pub const ACCESS_SECONDS: u64 = 60 * 60;
/// Attendees a workshop takes.
pub const MAX_ATTENDEES: usize = 200;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn random_token() -> Result<String, Refusal> {
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Refusal::new(500, "internal", "no randomness"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// A refusal in the channel's shape: an HTTP status, a code and a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
    /// The closed run, on `run_closed`.
    pub run: Option<Box<LocalRunV1>>,
}

impl Refusal {
    fn new(status: u16, code: &'static str, message: &str) -> Refusal {
        Refusal {
            status,
            code,
            message: message.to_owned(),
            run: None,
        }
    }
    fn not_found(what: &str) -> Refusal {
        Refusal::new(404, "not_found", &format!("{what} not found"))
    }
}

/// The tokens a join or refresh answers, as an OAuth token endpoint does.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Issued {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: u64,
}

/// Someone who joined. Kept on disk, refresh token included, so a restarted
/// host takes everyone back; access tokens are not, and are refreshed.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Attendee {
    pub id: String,
    pub name: String,
    refresh_token: String,
    #[serde(skip)]
    access_token: Option<String>,
    /// When the access token was issued: it works for [`ACCESS_SECONDS`].
    #[serde(skip)]
    access_issued_ms: u64,
    pub joined_at_ms: u64,
    pub last_seen_ms: u64,
    pub run: Option<AttendeeRun>,
    /// Lectures done: a lab solved, or a lecture without one read. Kept
    /// apart from the run, which the next lab replaces.
    #[serde(default)]
    pub completed: BTreeSet<String>,
}

/// An attendee's run of one lab. One at a time: a new start ends the last.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AttendeeRun {
    pub run_id: String,
    pub lecture_id: String,
    pub scenario_id: String,
    pub active: bool,
    pub started_at_ms: u64,
    pub solved_at_ms: Option<u64>,
    /// Each machine's last report.
    pub vms: BTreeMap<String, VmStateV3>,
    pub revealed_hints: BTreeSet<String>,
    pub solution_revealed: bool,
    pub solution_assisted: bool,
}

/// One workshop, as the host holds it.
#[derive(Clone, Debug)]
pub struct Workshop {
    pub bundle: WorkshopBundleV1,
    /// The host's own public key (OpenSSH), put into every attendee machine.
    pub host_key: Option<String>,
    attendees: BTreeMap<String, Attendee>,
}

/// What is saved between launches of the host.
#[derive(Deserialize, Serialize)]
struct Saved {
    attendees: Vec<Attendee>,
}

impl Workshop {
    pub fn new(bundle: WorkshopBundleV1) -> Workshop {
        Workshop {
            bundle,
            host_key: None,
            attendees: BTreeMap::new(),
        }
    }

    /// The roster as saved; [`Workshop::restore`] reads it back.
    pub fn save(&self) -> serde_json::Result<Vec<u8>> {
        serde_json::to_vec(&Saved {
            attendees: self.attendees.values().cloned().collect(),
        })
    }

    pub fn restore(&mut self, saved: &[u8]) -> serde_json::Result<()> {
        let saved: Saved = serde_json::from_slice(saved)?;
        self.attendees = saved
            .attendees
            .into_iter()
            .map(|attendee| (attendee.id.clone(), attendee))
            .collect();
        Ok(())
    }

    pub fn attendees(&self) -> impl Iterator<Item = &Attendee> {
        self.attendees.values()
    }

    /// Admits someone who showed the join secret (checked by the caller).
    pub fn join(&mut self, name: &str) -> Result<(String, Issued), Refusal> {
        let name: String = name.trim().chars().take(64).collect();
        if name.is_empty() {
            return Err(Refusal::new(400, "invalid_name", "a name is required"));
        }
        if self.attendees.len() >= MAX_ATTENDEES {
            return Err(Refusal::new(409, "workshop_full", "the workshop is full"));
        }
        let id = format!("attendee-{}", &random_token()?[..12]);
        let now = now_ms();
        self.attendees.insert(
            id.clone(),
            Attendee {
                id: id.clone(),
                name,
                refresh_token: random_token()?,
                access_token: None,
                access_issued_ms: 0,
                joined_at_ms: now,
                last_seen_ms: now,
                run: None,
                completed: BTreeSet::new(),
            },
        );
        let issued = self.issue(&id)?;
        Ok((id, issued))
    }

    /// A new access token for the holder of `refresh_token`. The refresh
    /// token stays: the roster on disk keeps working after a restart.
    pub fn refresh(&mut self, refresh_token: &str) -> Result<Issued, Refusal> {
        let id = self
            .attendees
            .values()
            .find(|attendee| attendee.refresh_token == refresh_token)
            .map(|attendee| attendee.id.clone())
            .ok_or_else(|| Refusal::new(401, "signed_out", "unknown refresh token"))?;
        self.issue(&id)
    }

    fn issue(&mut self, id: &str) -> Result<Issued, Refusal> {
        let access = random_token()?;
        let attendee = self
            .attendees
            .get_mut(id)
            .ok_or_else(|| Refusal::not_found("attendee"))?;
        attendee.access_token = Some(access.clone());
        attendee.access_issued_ms = now_ms();
        Ok(Issued {
            access_token: access,
            refresh_token: attendee.refresh_token.clone(),
            expires_in: ACCESS_SECONDS,
        })
    }

    /// Sends an attendee away: their tokens stop working at once.
    pub fn remove(&mut self, id: &str) -> bool {
        self.attendees.remove(id).is_some()
    }

    /// The attendee whose access token this is, while it lasts, marked as
    /// seen now. An expired one is refreshed by the attendee's app.
    pub fn caller(&mut self, access_token: &str) -> Option<String> {
        let now = now_ms();
        let attendee = self.attendees.values_mut().find(|attendee| {
            attendee.access_token.as_deref() == Some(access_token)
                && now.saturating_sub(attendee.access_issued_ms) < ACCESS_SECONDS * 1000
        })?;
        attendee.last_seen_ms = now;
        Some(attendee.id.clone())
    }

    fn attendee(&mut self, id: &str) -> Result<&mut Attendee, Refusal> {
        self.attendees
            .get_mut(id)
            .ok_or_else(|| Refusal::new(401, "signed_out", "not in this workshop"))
    }

    fn lab(&self, scenario_id: &str) -> Option<(&str, &WorkshopLabV1)> {
        self.bundle.course.lectures.iter().find_map(|lecture| {
            let lab = lecture.lab.as_ref()?;
            (lab.scenario_id == scenario_id).then_some((lecture.lecture_id.as_str(), lab))
        })
    }

    /// The workshop's course, as intar's catalog lists one.
    pub fn catalog(&mut self, id: &str) -> Result<LocalCatalogV1, Refusal> {
        let attendee = self.attendee(id)?;
        let (run, completed) = (attendee.run.clone(), attendee.completed.clone());
        let course = &self.bundle.course;
        let lectures = course
            .lectures
            .iter()
            .map(|lecture| {
                let scenario_id = lecture.lab.as_ref().map(|lab| lab.scenario_id.clone());
                let mine = run
                    .as_ref()
                    .filter(|run| run.lecture_id == lecture.lecture_id);
                let state = match mine {
                    _ if completed.contains(&lecture.lecture_id) => "completed",
                    Some(run) if run.active => "in_progress",
                    _ if lecture.waiting => "waiting_for_scenario",
                    _ => "available",
                };
                CatalogLectureV1 {
                    lecture_id: lecture.lecture_id.clone(),
                    title: lecture.title.clone(),
                    // Where the host picked it from.
                    summary: lecture.course_title.clone(),
                    category: String::new(),
                    tags: Vec::new(),
                    difficulty: None,
                    estimated_minutes: None,
                    scenario_id,
                    state: state.to_owned(),
                    active_run_id: mine.filter(|run| run.active).map(|run| run.run_id.clone()),
                }
            })
            .collect();
        Ok(LocalCatalogV1 {
            protocol: SUBSPACE_PROTOCOL_VERSION,
            courses: vec![CatalogCourseV1 {
                course_id: course.course_id.clone(),
                organization_id: None,
                organization_name: None,
                title: course.title.clone(),
                summary: String::new(),
                body_markdown: course.body_markdown.clone(),
                sequential: false,
                lectures,
                hostable: false,
            }],
        })
    }

    /// A lecture's theory; with `complete`, a lecture without a lab is
    /// marked read. A lab's lecture completes only by solving it.
    pub fn lecture(
        &mut self,
        id: &str,
        lecture_id: &str,
        complete: bool,
    ) -> Result<LocalLectureAnswerV1, Refusal> {
        let lectures = &self.bundle.course.lectures;
        let (index, lecture) = lectures
            .iter()
            .enumerate()
            .find(|(_, lecture)| lecture.lecture_id == lecture_id)
            .ok_or_else(|| Refusal::not_found("lecture"))?;
        let readable = lecture.lab.is_none();
        let attendee = self
            .attendees
            .get_mut(id)
            .ok_or_else(|| Refusal::new(401, "signed_out", "not in this workshop"))?;
        if complete && readable {
            attendee.completed.insert(lecture_id.to_owned());
        }
        let done = attendee.completed.contains(lecture_id);
        Ok(LocalLectureAnswerV1 {
            protocol: SUBSPACE_PROTOCOL_VERSION,
            locked: false,
            lecture: Some(LocalLectureV1 {
                course_id: self.bundle.course.course_id.clone(),
                lecture_id: lecture.lecture_id.clone(),
                title: lecture.title.clone(),
                body_markdown: lecture.body_markdown.clone(),
                ordinal: index as u32 + 1,
                count: lectures.len() as u32,
                state: if done { "completed" } else { "available" }.to_owned(),
            }),
        })
    }

    fn view(&self, attendee: &str, run: &AttendeeRun) -> Result<LocalRunV1, Refusal> {
        let (_, lab) = self
            .lab(&run.scenario_id)
            .ok_or_else(|| Refusal::not_found("lab"))?;
        Ok(LocalRunV1 {
            run_id: run.run_id.clone(),
            scenario_id: run.scenario_id.clone(),
            state: if run.active { "ready" } else { "ended" }.to_owned(),
            active: run.active,
            user_id: Some(attendee.to_owned()),
            execution_id: Some(run.run_id.clone()),
            generation: Some(1),
            machines: lab
                .machines
                .iter()
                .map(|machine| LocalRunMachineV1 {
                    name: machine.name.clone(),
                    runtime_name: None,
                    image: machine.image.clone(),
                    spec: machine.spec.clone(),
                    kino: machine.kino.clone(),
                    mode: "learn".to_owned(),
                    cpu_millis: machine.cpu_millis,
                    memory_mib: machine.memory_mib,
                    disk_mib: machine.disk_mib,
                    egress: machine.egress,
                    terminal: machine.terminal,
                    peers: machine.peers.clone(),
                })
                .collect(),
            extra_authorized_keys: self.host_key.iter().cloned().collect(),
        })
    }

    /// The machine of `attendee`'s running lab that the host's shell opens:
    /// the first with a terminal. A cluster's nodes have none.
    pub fn shell_machine(&self, attendee: &str) -> Option<String> {
        let run = self
            .attendees
            .get(attendee)?
            .run
            .as_ref()
            .filter(|run| run.active)?;
        let (_, lab) = self.lab(&run.scenario_id)?;
        lab.machines
            .iter()
            .find(|machine| machine.terminal)
            .map(|machine| machine.name.clone())
    }

    /// Starts a run of a lab, ending the attendee's last one. Starting the
    /// lab that runs already answers that run.
    pub fn start(&mut self, id: &str, scenario_id: &str) -> Result<(LocalRunV1, bool), Refusal> {
        let lecture_id = self
            .lab(scenario_id)
            .map(|(lecture, _)| lecture.to_owned())
            .ok_or_else(|| Refusal::not_found("scenario"))?;
        let attendee = self.attendee(id)?;
        if let Some(run) = &attendee.run
            && run.active
            && run.scenario_id == scenario_id
        {
            let run = run.clone();
            return Ok((self.view(id, &run)?, true));
        }
        let run = AttendeeRun {
            run_id: format!("workshop-run-{}", &random_token()?[..16]),
            lecture_id,
            scenario_id: scenario_id.to_owned(),
            active: true,
            started_at_ms: now_ms(),
            solved_at_ms: None,
            vms: BTreeMap::new(),
            revealed_hints: BTreeSet::new(),
            solution_revealed: false,
            solution_assisted: false,
        };
        attendee.run = Some(run.clone());
        Ok((self.view(id, &run)?, false))
    }

    fn own_run(&mut self, id: &str, run_id: &str) -> Result<AttendeeRun, Refusal> {
        self.attendee(id)?
            .run
            .clone()
            .filter(|run| run.run_id == run_id)
            .ok_or_else(|| Refusal::not_found("run"))
    }

    pub fn run(&mut self, id: &str, run_id: &str) -> Result<LocalRunV1, Refusal> {
        let run = self.own_run(id, run_id)?;
        self.view(id, &run)
    }

    pub fn end(&mut self, id: &str, run_id: &str) -> Result<LocalRunV1, Refusal> {
        self.own_run(id, run_id)?;
        let attendee = self.attendee(id)?;
        let Some(run) = attendee.run.as_mut() else {
            return Err(Refusal::not_found("run"));
        };
        run.active = false;
        let run = run.clone();
        self.view(id, &run)
    }

    /// Keeps the VMs' states for the roster and the learning panel. A report
    /// names only this attendee's run and its machines. With the run, whether
    /// this report solved it.
    pub fn report(
        &mut self,
        id: &str,
        run_id: &str,
        vms: Vec<VmStateV3>,
    ) -> Result<(LocalRunV1, bool), Refusal> {
        let run = self.own_run(id, run_id)?;
        let view = self.view(id, &run)?;
        if !run.active {
            return Err(Refusal {
                run: Some(Box::new(view)),
                ..Refusal::new(409, "run_closed", "the run has ended")
            });
        }
        let names: BTreeSet<&str> = view
            .machines
            .iter()
            .map(|machine| machine.name.as_str())
            .collect();
        if vms.is_empty()
            || vms.len() > names.len()
            || vms.iter().any(|vm| {
                !names.contains(vm.name.as_str()) || vm.run_id != run_id || vm.owner_user_id != id
            })
        {
            return Err(Refusal::new(
                400,
                "invalid_report",
                "vms must be this run's machines",
            ));
        }
        let solved = {
            let attendee = self.attendee(id)?;
            let Some(run) = attendee.run.as_mut() else {
                return Err(Refusal::not_found("run"));
            };
            for vm in vms {
                run.vms.insert(vm.name.clone(), vm);
            }
            run.clone()
        };
        let now_solved = solved.solved_at_ms.is_none() && self.learning_of(&solved)?.solved;
        if now_solved {
            let attendee = self.attendee(id)?;
            attendee.completed.insert(solved.lecture_id.clone());
            if let Some(run) = attendee.run.as_mut() {
                run.solved_at_ms = Some(now_ms());
            }
        }
        Ok((view, now_solved))
    }

    pub fn learning(&mut self, id: &str, run_id: &str) -> Result<LocalRunLearningV1, Refusal> {
        let run = self.own_run(id, run_id)?;
        self.learning_of(&run)
    }

    /// Reveals the hint `key` when it is the next one of its ladder.
    pub fn reveal_hint(
        &mut self,
        id: &str,
        run_id: &str,
        key: &str,
    ) -> Result<LocalRunLearningV1, Refusal> {
        let run = self.own_run(id, run_id)?;
        let unlocked = self
            .learning_of(&run)?
            .hints
            .iter()
            .any(|hint| hint.key == key && hint.unlocked);
        if !unlocked {
            return Err(Refusal::new(
                409,
                "hint_locked",
                "that hint cannot be revealed yet",
            ));
        }
        if let Some(run) = self.attendee(id)?.run.as_mut() {
            run.revealed_hints.insert(key.to_owned());
        }
        self.learning(id, run_id)
    }

    /// The trainer is in the room: the solution is never locked.
    pub fn reveal_solution(
        &mut self,
        id: &str,
        run_id: &str,
    ) -> Result<LocalRunLearningV1, Refusal> {
        self.own_run(id, run_id)?;
        if let Some(run) = self.attendee(id)?.run.as_mut() {
            run.solution_assisted |= !run.solution_revealed && run.solved_at_ms.is_none();
            run.solution_revealed = true;
        }
        self.learning(id, run_id)
    }

    /// What the learning panel shows, from the lab's tasks and the machines'
    /// last reports.
    pub fn learning_of(&self, run: &AttendeeRun) -> Result<LocalRunLearningV1, Refusal> {
        let (lecture_id, lab) = self
            .lab(&run.scenario_id)
            .ok_or_else(|| Refusal::not_found("lab"))?;
        let lecture = self
            .bundle
            .course
            .lectures
            .iter()
            .find(|lecture| lecture.lecture_id == lecture_id);
        let checks: Vec<LocalRunCheckV1> = lab
            .tasks
            .iter()
            .map(|task| {
                let status = run
                    .vms
                    .get(&task.machine)
                    .and_then(|vm| vm.lab.as_ref())
                    .and_then(|lab| lab.tasks.iter().find(|reported| reported.id == task.id))
                    .map(|reported| reported.status);
                LocalRunCheckV1 {
                    key: task.id.clone(),
                    machine: task.machine.clone(),
                    title: task.title.clone(),
                    description: task.body.clone(),
                    status: match status {
                        Some(CheckStatus::Pass) => "verified",
                        Some(CheckStatus::Fail | CheckStatus::Error) => "needs_repair",
                        Some(CheckStatus::Pending) | None => "checking",
                    }
                    .to_owned(),
                    optional: task.optional,
                }
            })
            .collect();
        // One ladder for the lab, one per task; each unlocks in order.
        let ladders = std::iter::once((None, &lab.hints)).chain(
            lab.tasks
                .iter()
                .map(|task| (Some(task.id.clone()), &task.hints)),
        );
        let mut hints = Vec::new();
        for (check_key, ladder) in ladders {
            let mut next = true;
            for hint in ladder {
                let key = format!("{}:{}", check_key.as_deref().unwrap_or("lab"), hint.id);
                let revealed = run.revealed_hints.contains(&key);
                hints.push(LocalRunHintV1 {
                    unlocked: !revealed && next,
                    title: revealed.then(|| hint.title.clone()).flatten(),
                    body_markdown: revealed.then(|| hint.body.clone()),
                    key,
                    check_key: check_key.clone(),
                    revealed,
                });
                next &= revealed;
            }
        }
        let solved = checks
            .iter()
            .filter(|check| !check.optional)
            .all(|check| check.status == "verified")
            && !checks.is_empty();
        Ok(LocalRunLearningV1 {
            run_id: run.run_id.clone(),
            lecture_title: lecture.map(|lecture| lecture.title.clone()),
            lecture_markdown: lecture
                .map(|lecture| lecture.body_markdown.clone())
                .filter(|markdown| !markdown.is_empty())
                .unwrap_or_else(|| lab.briefing.clone()),
            solved: solved || run.solved_at_ms.is_some(),
            checks,
            hints,
            solution: LocalRunSolutionV1 {
                unlocked: true,
                revealed: run.solution_revealed,
                assisted: run.solution_assisted,
                body_markdown: run.solution_revealed.then(|| lab.solution.clone()),
            },
        })
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use intar_contracts::bridge::{VmTerminalStateKindV1, VmTerminalStateV1};
    use intar_contracts::bridge_v9::{LabState, VmLabV1, VmPhaseV2, VmTaskV1};
    use intar_contracts::scenario::{HintV1, RevisionTaskV1};
    use subspace::contract::{WorkshopCourseV1, WorkshopLectureV1, WorkshopMachineV1};

    pub(crate) fn bundle() -> WorkshopBundleV1 {
        let hint = |id: &str| HintV1 {
            id: id.into(),
            title: Some(format!("{id} title")),
            body: format!("{id} body"),
        };
        WorkshopBundleV1 {
            protocol: 1,
            expires_at_unix_ms: u64::MAX,
            course: WorkshopCourseV1 {
                course_id: "course".into(),
                title: "Course".into(),
                body_markdown: String::new(),
                lectures: vec![
                    WorkshopLectureV1 {
                        lecture_id: "intro".into(),
                        title: "Intro".into(),
                        body_markdown: "Read me.".into(),
                        course_title: "Course".into(),
                        lab: None,
                        waiting: false,
                    },
                    WorkshopLectureV1 {
                        lecture_id: "web".into(),
                        title: "Web".into(),
                        body_markdown: String::new(),
                        course_title: "Course".into(),
                        lab: Some(WorkshopLabV1 {
                            scenario_id: "acme/web".into(),
                            rev: "r1".into(),
                            guest_contract: 3,
                            title: "Web".into(),
                            briefing: "Fix it.".into(),
                            solution: "SOLUTION".into(),
                            hints: vec![hint("start")],
                            tasks: vec![RevisionTaskV1 {
                                id: "serve".into(),
                                title: "Serve".into(),
                                body: None,
                                machine: "web".into(),
                                needs: vec![],
                                optional: false,
                                ordinal: 0,
                                hints: vec![hint("port"), hint("config")],
                            }],
                            machines: vec![WorkshopMachineV1 {
                                name: "web".into(),
                                image: format!("sha256:{}", "a".repeat(64)),
                                spec: format!("sha256:{}", "b".repeat(64)),
                                kino: format!("sha256:{}", "c".repeat(64)),
                                cpu_millis: 1000,
                                memory_mib: 512,
                                disk_mib: 4096,
                                egress: false,
                                terminal: true,
                                cluster: false,
                                peers: vec![],
                            }],
                        }),
                        waiting: false,
                    },
                ],
            },
        }
    }

    pub(crate) fn vm(owner: &str, run_id: &str, status: CheckStatus) -> VmStateV3 {
        VmStateV3 {
            owner_user_id: owner.into(),
            runtime_execution_id: run_id.into(),
            generation: 1,
            run_id: run_id.into(),
            name: "web".into(),
            desired_version: None,
            phase: VmPhaseV2::Ready,
            image: None,
            kino: None,
            start: None,
            network: None,
            terminal: VmTerminalStateV1 {
                state: VmTerminalStateKindV1::Pending,
                target: None,
                reason: None,
                observed_at_unix_ms: 0,
            },
            runtime_constraints: None,
            resource_state: None,
            sandbox: None,
            ssh_host_keys_openssh: Vec::new(),
            lab: Some(VmLabV1 {
                state: LabState::Ready,
                kino_version: "test".into(),
                ready: vec![],
                tasks: vec![VmTaskV1 {
                    id: "serve".into(),
                    status,
                    message: String::new(),
                    passed_at_unix_ms: None,
                }],
                verify: None,
                timings_ms: BTreeMap::new(),
                failure: None,
            }),
            archive: None,
            error: None,
            updated_at_unix_ms: 0,
        }
    }

    #[test]
    fn an_attendee_joins_runs_a_lab_and_solves_it() {
        let mut workshop = Workshop::new(bundle());
        let (id, issued) = workshop.join("  Ada  ").expect("join");
        assert_eq!(workshop.caller(&issued.access_token), Some(id.clone()));
        assert_eq!(workshop.caller("someone else"), None);

        let catalog = workshop.catalog(&id).expect("catalog");
        let lectures = &catalog.courses[0].lectures;
        assert_eq!(lectures[1].scenario_id.as_deref(), Some("acme/web"));
        assert_eq!(lectures[1].state, "available");

        let (run, reused) = workshop.start(&id, "acme/web").expect("start");
        assert!(!reused && run.active);
        assert_eq!(run.user_id.as_deref(), Some(id.as_str()));
        assert_eq!(
            workshop.start(&id, "acme/web").expect("again").0.run_id,
            run.run_id
        );

        // Hints unlock in ladder order; the solution is open, and marks the
        // run assisted when revealed before it is solved.
        let learning = workshop.learning(&id, &run.run_id).expect("learning");
        assert_eq!(learning.checks[0].status, "checking");
        let config = learning
            .hints
            .iter()
            .find(|hint| hint.key == "serve:config")
            .expect("hint");
        assert!(!config.unlocked && config.body_markdown.is_none());
        assert!(
            workshop
                .reveal_hint(&id, &run.run_id, "serve:config")
                .is_err()
        );
        let learning = workshop
            .reveal_hint(&id, &run.run_id, "serve:port")
            .expect("port");
        assert!(
            learning
                .hints
                .iter()
                .any(|hint| hint.key == "serve:config" && hint.unlocked)
        );

        // Someone else's report, or a machine the run lacks, is refused.
        assert!(
            workshop
                .report(
                    &id,
                    &run.run_id,
                    vec![vm("other", &run.run_id, CheckStatus::Pass)]
                )
                .is_err()
        );
        let (_, solved) = workshop
            .report(
                &id,
                &run.run_id,
                vec![vm(&id, &run.run_id, CheckStatus::Fail)],
            )
            .expect("report");
        assert!(!solved);
        assert_eq!(
            workshop
                .learning(&id, &run.run_id)
                .expect("learning")
                .checks[0]
                .status,
            "needs_repair"
        );
        // The report that solves it says so, so the host saves it at once.
        let (_, solved) = workshop
            .report(
                &id,
                &run.run_id,
                vec![vm(&id, &run.run_id, CheckStatus::Pass)],
            )
            .expect("report");
        assert!(solved);
        let learning = workshop.learning(&id, &run.run_id).expect("learning");
        assert!(learning.solved);
        assert_eq!(
            workshop.catalog(&id).expect("catalog").courses[0].lectures[1].state,
            "completed"
        );
        let solution = workshop
            .reveal_solution(&id, &run.run_id)
            .expect("solution")
            .solution;
        assert_eq!(solution.body_markdown.as_deref(), Some("SOLUTION"));
        assert!(!solution.assisted);

        // An ended run refuses reports with run_closed, as intar does.
        workshop.end(&id, &run.run_id).expect("end");
        let refused = workshop
            .report(
                &id,
                &run.run_id,
                vec![vm(&id, &run.run_id, CheckStatus::Pass)],
            )
            .expect_err("closed");
        assert_eq!(refused.code, "run_closed");
        assert!(refused.run.is_some_and(|run| !run.active));

        // A solved lecture stays completed when a new run replaces the old.
        workshop.start(&id, "acme/web").expect("rerun");
        assert_eq!(
            workshop.catalog(&id).expect("catalog").courses[0].lectures[1].state,
            "completed"
        );
    }

    #[test]
    fn a_lecture_without_a_lab_completes_when_read() {
        let mut workshop = Workshop::new(bundle());
        let (id, _) = workshop.join("Ada").expect("join");
        let state = |workshop: &mut Workshop, lecture: &str, complete: bool| {
            workshop
                .lecture(&id, lecture, complete)
                .expect("lecture")
                .lecture
                .expect("theory")
                .state
        };
        assert_eq!(state(&mut workshop, "intro", false), "available");
        assert_eq!(state(&mut workshop, "intro", true), "completed");
        // A lab's lecture completes only by solving its lab.
        assert_eq!(state(&mut workshop, "web", true), "available");
        let lectures = &workshop.catalog(&id).expect("catalog").courses[0].lectures;
        assert_eq!(
            (lectures[0].state.as_str(), lectures[1].state.as_str()),
            ("completed", "available")
        );
        // It is kept with the roster.
        let mut restarted = Workshop::new(bundle());
        restarted
            .restore(&workshop.save().expect("save"))
            .expect("restore");
        assert_eq!(
            restarted.catalog(&id).expect("catalog").courses[0].lectures[0].state,
            "completed"
        );
    }

    #[test]
    fn a_restarted_host_takes_attendees_back_through_refresh() {
        let mut workshop = Workshop::new(bundle());
        let (id, issued) = workshop.join("Grace").expect("join");
        let saved = workshop.save().expect("save");

        let mut restarted = Workshop::new(bundle());
        restarted.restore(&saved).expect("restore");
        // The access token is gone; the refresh token brings the attendee back.
        assert_eq!(restarted.caller(&issued.access_token), None);
        let fresh = restarted.refresh(&issued.refresh_token).expect("refresh");
        assert_eq!(restarted.caller(&fresh.access_token), Some(id.clone()));
        // An access token lasts an hour, as the token answer says.
        if let Some(attendee) = restarted.attendees.get_mut(&id) {
            attendee.access_issued_ms = 0;
        }
        assert_eq!(restarted.caller(&fresh.access_token), None);
        let fresh = restarted.refresh(&issued.refresh_token).expect("refresh");
        assert_eq!(restarted.caller(&fresh.access_token), Some(id.clone()));
        // The refresh token stays, so a roster saved before a refresh still
        // takes the attendee back.
        assert_eq!(fresh.refresh_token, issued.refresh_token);
        // An attendee the host sent away is not taken back.
        assert!(restarted.remove(&id));
        assert_eq!(restarted.caller(&fresh.access_token), None);
        assert!(restarted.refresh(&issued.refresh_token).is_err());
    }
}

//! What the window shows, and how the engine's events change it. No GPUI
//! here, so it is tested without a window.

use subspace::contract::{
    CatalogCourseV1, CatalogLectureV1, LocalLectureAnswerV1, LocalRunLearningV1, LocalRunRecapV1,
    LocalRunSummaryV1, LocalRunV1, WorkshopPickV1,
};
use tokio::sync::mpsc::UnboundedReceiver;

use crate::terminal::Terminal;
pub use crate::workshop::{RosterRow, SavedWorkshop};

/// The most lectures one workshop holds; intar takes no more.
pub const WORKSHOP_MAX_LECTURES: usize = 50;

/// What the UI asks of the engine.
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    /// Sent once at launch: use the stored sign-in, if there is one.
    Restore,
    SignIn,
    SignOut,
    LoadCatalog,
    StartRun {
        scenario_id: String,
        organization_id: Option<String>,
    },
    ReadRun {
        run_id: String,
    },
    EndRun {
        run_id: String,
    },
    /// Sent once at launch: ask intar whether a newer app is offered.
    CheckUpdate,
    /// Download the offered app, put it in this one's place and start it.
    InstallUpdate,
    /// A call about what the learner reads; it never touches the machine.
    Learn(Learn),
    /// A call about runs that are over, as the website's runs page and recap
    /// show them; it never touches the machine either.
    History(History),
    /// Hosting or joining a workshop on the local network.
    Workshop(WorkshopCall),
    /// What the app keeps on disk, as Settings shows it.
    Storage(StorageCall),
}

#[derive(Debug, PartialEq, Eq)]
pub enum StorageCall {
    Measure,
    /// The unpacked lab images; refused while a machine runs.
    DeleteLabs,
    /// Every prepared workshop and the images it serves; refused while hosting.
    DeleteWorkshops,
}

/// Workshop mode (#584).
#[derive(Debug, PartialEq, Eq)]
pub enum WorkshopCall {
    /// Prepare the picked lectures as a workshop titled `title`, keep it,
    /// and serve it.
    Prepare {
        title: String,
        picks: Vec<WorkshopPickV1>,
    },
    /// Serve a kept workshop, by its id: no network needed.
    Host {
        id: String,
    },
    /// Delete a kept workshop, by its id.
    Forget {
        id: String,
    },
    StopHosting,
    /// Open a shell in an attendee's lab, by the attendee's id.
    Shell {
        attendee: String,
    },
    /// Send an attendee away, by their id.
    Remove {
        attendee: String,
    },
    /// Join with the six-word code, at `address` or wherever a host answers.
    Join {
        code: String,
        name: String,
        address: Option<String>,
    },
    Leave,
}

/// The learner's runs, an ended run's recap and its replay.
#[derive(Debug, PartialEq, Eq)]
pub enum History {
    List,
    Recap {
        run_id: String,
    },
    /// One replay part's recording.
    Replay {
        run_id: String,
        artifact_id: String,
    },
}

/// The theory and help around a lab, as the website's lecture page and
/// learning panel show them.
#[derive(Debug, PartialEq, Eq)]
pub enum Learn {
    Lecture(LectureRef),
    /// Marks a lecture without a lab as read.
    CompleteLecture(LectureRef),
    /// The run's theory, checks, hints and solution. The engine asks it
    /// itself when a run opens and after each report of its machine.
    Run {
        run_id: String,
    },
    RevealHint {
        run_id: String,
        hint_key: String,
    },
    RevealSolution {
        run_id: String,
    },
}

/// A lecture as intar's routes name it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LectureRef {
    pub course_id: String,
    pub lecture_id: String,
    pub organization_id: Option<String>,
}

/// What the engine tells the UI.
#[derive(Debug)]
pub enum Event {
    /// The link to open in the learner's browser.
    SignInStarted(String),
    SignedIn,
    SignedOut,
    Catalog(Vec<CatalogCourseV1>),
    /// The theory of the lecture on screen, or that it is locked.
    Lecture(LocalLectureAnswerV1),
    /// The run's theory, checks, hints and solution: after it opened, after
    /// a report of its machine, and after a reveal.
    Learning(LocalRunLearningV1),
    /// A run as the server holds it: after a start, a read or an end.
    Run(LocalRunV1),
    /// The learner's runs, newest first as intar lists them.
    History(Vec<LocalRunSummaryV1>),
    Recap(LocalRunRecapV1),
    /// One replay part's asciicast.
    Replay {
        run_id: String,
        artifact_id: String,
        cast: Vec<u8>,
    },
    /// Where the run's machine on this computer stands.
    Machine(MachineStatus),
    /// A machine's terminal is open; the receiver hears when its grid changed.
    Terminal(Terminal, UnboundedReceiver<()>),
    /// The version of a newer app that intar offers, or that there is none.
    Update(Option<String>),
    /// The update could not be installed; this app goes on as it is.
    UpdateFailed(String),
    /// The new app is in place and starting: this one quits.
    Restart,
    Failed(String),
    /// The host's preparation failed: it is no longer under way.
    PreparingFailed(String),
    /// The host's preparation: `done` of `total` bytes of the image on its way.
    WorkshopPreparing {
        done: u64,
        total: u64,
    },
    /// The workshop is served: the code to share, and where.
    Hosting {
        course: String,
        code: String,
        address: String,
    },
    /// Who joined the hosted workshop, and how far they are.
    Roster(Vec<RosterRow>),
    /// The workshops kept on this computer.
    Saved(Vec<SavedWorkshop>),
    HostingStopped,
    /// This app attends the workshop at `host`; what follows is the host's.
    Joined {
        host: String,
    },
    /// Back to the app's own sign-in, with why when the host ended it.
    LeftWorkshop(Option<String>),
    /// The host's shell into an attendee's lab, by the attendee's id.
    Shell {
        attendee: String,
        terminal: Terminal,
        changes: UnboundedReceiver<()>,
    },
    /// How many of the host's shells are open in this attendee's lab.
    HostShells(usize),
    /// What the app keeps on disk, and why a delete was refused.
    Storage {
        usage: crate::storage::Usage,
        refused: Option<String>,
    },
}

/// The run's machine on this computer, from its start to what its lab reports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MachineStatus {
    Starting,
    /// The machine's image is on its way: `done` of `total` bytes.
    Downloading {
        done: u64,
        total: u64,
    },
    Booting,
    /// The lab is up; `passed` of its `tasks` are solved.
    Ready {
        passed: usize,
        tasks: usize,
    },
    /// The run is ending: the machine has stopped and its sessions are sent
    /// to intar.
    Saving,
    /// In words the learner can read.
    Failed(String),
}

impl MachineStatus {
    /// What one report of the guest's Kino means for the learner.
    pub fn of(report: &zpm::reports::GuestReport) -> Self {
        use intar_contracts::bridge_v9::{CheckStatus, LabState};
        if let Some(reason) = &report.failed {
            return Self::Failed(format!("The machine failed to start: {reason}"));
        }
        match report.lab.state {
            LabState::Failed => Self::Failed("The lab on this machine failed to start.".to_owned()),
            LabState::Preparing => Self::Booting,
            LabState::Ready => Self::Ready {
                passed: report
                    .lab
                    .tasks
                    .iter()
                    .filter(|task| task.status == CheckStatus::Pass)
                    .count(),
                tasks: report.lab.tasks.len(),
            },
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Screen {
    /// Until the engine has looked in the keychain.
    #[default]
    Starting,
    SignedOut,
    /// Waiting for the browser; the link is shown in case none opened.
    SigningIn(String),
    Loading,
    Catalog,
    /// One lecture of the catalog, by its course's and its own position.
    Lecture {
        course: usize,
        lecture: usize,
    },
    /// Waiting for the server's answer about a run.
    OpeningRun,
    Run(LocalRunV1),
    /// The learner's runs.
    History,
    /// An ended run's recap, by its id.
    Recap(String),
    /// Picking lectures to host or a kept workshop, preparing it, and its roster.
    Host,
    /// Entering a workshop's code.
    Join,
}

#[derive(Debug, Default)]
pub struct State {
    pub screen: Screen,
    /// The courses as last loaded; the lecture screen points into them.
    pub catalog: Vec<CatalogCourseV1>,
    /// The last failure, shown until the next event that is not one.
    pub error: Option<String>,
    /// The machine of the run on screen, once the engine started on it.
    pub machine: Option<MachineStatus>,
    /// How far the machine's start came: 0 starting, 1 downloading, 2 booting,
    /// 3 ready. A
    /// failure keeps it, so the screen can say where the start stopped.
    pub stage: usize,
    /// The course the catalog shows.
    pub course: usize,
    /// The version of a newer app on offer.
    pub update: Option<String>,
    /// The offered app is being downloaded and installed.
    pub updating: bool,
    /// The theory of the lecture on screen, once intar answered.
    pub theory: Option<LocalLectureAnswerV1>,
    /// What the run on screen teaches, once intar answered.
    pub learning: Option<LocalRunLearningV1>,
    /// The learner's runs, once intar answered.
    pub history: Option<Vec<LocalRunSummaryV1>>,
    /// The recap on screen, once intar answered.
    pub recap: Option<LocalRunRecapV1>,
    /// The replay part chosen on the recap, by its recording's id.
    pub replay: Option<String>,
    /// The screen a run was opened from, to return to when the server refuses.
    opened_from: Option<Screen>,
    /// The workshop this app hosts, once it is served.
    pub hosting: Option<HostingView>,
    /// The host's preparation, while it downloads: done and total bytes.
    pub preparing: Option<(u64, u64)>,
    pub roster: Vec<RosterRow>,
    /// The lectures picked for the next workshop, in order.
    pub picks: Vec<WorkshopPickV1>,
    /// The workshops kept on this computer.
    pub saved: Vec<SavedWorkshop>,
    /// The host this app attends a workshop at.
    pub attending: Option<String>,
    /// The host's shells open in this app's lab.
    pub host_shells: usize,
    /// The app's own sign-in is in use.
    pub signed_in: bool,
    /// An update check is under way.
    pub checking_update: bool,
    /// An update check answered since launch.
    pub update_checked: bool,
    /// What the app keeps on disk, once measured.
    pub storage: Option<crate::storage::Usage>,
    /// Why the last delete in Settings was refused.
    pub storage_refused: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostingView {
    pub course: String,
    pub code: String,
    pub address: String,
}

/// The runs page's groups, as the website's runs page has them.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct RunGroups<'a> {
    /// Runs the learner is working in.
    pub active: Vec<&'a LocalRunSummaryV1>,
    /// Runs that ended and are still being saved.
    pub finishing: Vec<&'a LocalRunSummaryV1>,
    /// One per scenario, the latest first.
    pub past: Vec<Scenario<'a>>,
}

/// A scenario's settled runs, each with its attempt number (1 is the
/// earliest), the latest first.
#[derive(Debug, PartialEq, Eq)]
pub struct Scenario<'a> {
    /// Organization and scenario: two organizations may share a scenario id.
    pub key: String,
    pub attempts: Vec<(usize, &'a LocalRunSummaryV1)>,
}

/// Groups runs as `groupMyRunsByActivity` and `groupSettledRunsByScenario`
/// do on the website.
pub fn group_runs(runs: &[LocalRunSummaryV1]) -> RunGroups<'_> {
    let mut groups = RunGroups::default();
    let mut settled = Vec::new();
    for run in runs {
        match run.activity.as_str() {
            "foreground" => groups.active.push(run),
            "background" => groups.finishing.push(run),
            _ => settled.push(run),
        }
    }
    settled.sort_by(|a, b| (a.created_at, &a.run_id).cmp(&(b.created_at, &b.run_id)));
    for run in settled {
        let key = format!(
            "{}\u{0}{}",
            run.organization_id.as_deref().unwrap_or("public"),
            run.scenario_id
        );
        match groups.past.iter_mut().find(|group| group.key == key) {
            Some(group) => {
                let attempt = group.attempts.len() + 1;
                group.attempts.insert(0, (attempt, run));
            }
            None => groups.past.push(Scenario {
                key,
                attempts: vec![(1, run)],
            }),
        }
    }
    groups.past.sort_by(|a, b| {
        let latest = |group: &Scenario| group.attempts.first().map_or(0, |(_, run)| run.created_at);
        latest(b).cmp(&latest(a)).then_with(|| a.key.cmp(&b.key))
    });
    groups
}

impl State {
    /// Asks intar for a newer app; Settings says it is asking.
    pub fn check_update(&mut self) -> Command {
        self.checking_update = true;
        Command::CheckUpdate
    }

    /// Applies an event; the command to send next, if any.
    pub fn apply(&mut self, event: Event) -> Option<Command> {
        if !matches!(
            event,
            Event::Failed(_)
                | Event::Machine(_)
                | Event::Learning(_)
                | Event::Terminal(..)
                | Event::Update(_)
                | Event::UpdateFailed(_)
                | Event::Restart
                | Event::WorkshopPreparing { .. }
                | Event::PreparingFailed(_)
                | Event::Roster(_)
                | Event::Shell { .. }
                | Event::HostShells(_)
                | Event::Storage { .. }
        ) && self.screen != Screen::Loading
        {
            // What is said while the catalog loads, as why a workshop was
            // left, stays until the learner moves on.
            self.error = None;
        }
        match event {
            Event::SignInStarted(url) => self.screen = Screen::SigningIn(url),
            Event::SignedIn => {
                self.signed_in = true;
                self.screen = Screen::Loading;
                return Some(Command::LoadCatalog);
            }
            Event::SignedOut => {
                self.signed_in = false;
                self.machine = None;
                self.stage = 0;
                self.catalog.clear();
                // The next account's runs are not this one's.
                self.history = None;
                self.recap = None;
                // The engine stopped serving with the sign-in.
                self.hosting = None;
                self.preparing = None;
                self.roster.clear();
                self.screen = Screen::SignedOut;
            }
            Event::Catalog(courses) => {
                self.catalog = courses;
                // A reload while a lecture or a run is open keeps that screen.
                if matches!(self.screen, Screen::Loading | Screen::Catalog)
                    || self.lecture().is_none() && matches!(self.screen, Screen::Lecture { .. })
                {
                    self.screen = Screen::Catalog;
                }
            }
            Event::Run(run) => {
                // A run that has ended has no machine; a new run starts without one.
                let same = matches!(&self.screen, Screen::Run(shown) if shown.run_id == run.run_id);
                if !run.active || !same {
                    self.machine = None;
                    self.stage = 0;
                }
                // The answer to a start or a read opens the run; news about a
                // run the learner has left does not pull them back to it.
                if same || self.screen == Screen::OpeningRun {
                    if !same {
                        self.learning = None;
                    }
                    self.screen = Screen::Run(run);
                }
            }
            Event::Lecture(answer) => {
                let (_, shown) = self.lecture()?;
                // An answer about a lecture the learner has since left.
                if answer
                    .lecture
                    .as_ref()
                    .is_some_and(|theory| theory.lecture_id != shown.lecture_id)
                {
                    return None;
                }
                // The lecture moved on, as after Mark as read: the catalog's
                // states are behind.
                let stale = answer
                    .lecture
                    .as_ref()
                    .is_some_and(|theory| theory.state != shown.state);
                self.theory = Some(answer);
                return stale.then_some(Command::LoadCatalog);
            }
            Event::History(runs) => self.history = Some(runs),
            // An answer about a recap the learner has since left is dropped.
            Event::Recap(recap) => {
                if self.screen == Screen::Recap(recap.run_id.clone()) {
                    self.recap = Some(recap);
                }
            }
            // The window keeps the replay's player.
            Event::Replay { .. } => {}
            Event::Learning(learning) => {
                if matches!(&self.screen, Screen::Run(run) if run.run_id == learning.run_id) {
                    self.learning = Some(learning);
                }
            }
            // The window keeps the terminal; it is no part of what is tested here.
            Event::Terminal(..) => {}
            Event::Update(version) => {
                self.update = version;
                self.updating = false;
                self.checking_update = false;
                self.update_checked = true;
            }
            Event::Storage { usage, refused } => {
                self.storage = Some(usage);
                self.storage_refused = refused;
            }
            // The screen stays where it is: an update is beside the point of it.
            Event::UpdateFailed(message) => {
                self.updating = false;
                self.error = Some(message);
            }
            // The window quits; nothing of its state matters any more.
            Event::Restart => {}
            Event::WorkshopPreparing { done, total } => self.preparing = Some((done, total)),
            Event::PreparingFailed(message) => {
                self.preparing = None;
                self.error = Some(message);
            }
            Event::Hosting {
                course,
                code,
                address,
            } => {
                self.preparing = None;
                self.picks.clear();
                self.hosting = Some(HostingView {
                    course,
                    code,
                    address,
                });
                self.screen = Screen::Host;
            }
            Event::Roster(rows) => self.roster = rows,
            Event::Saved(saved) => self.saved = saved,
            // The window keeps the shell's view.
            Event::Shell { .. } => {}
            Event::HostShells(open) => self.host_shells = open,
            Event::HostingStopped => {
                self.hosting = None;
                self.preparing = None;
                // The screen stays: it now offers another workshop to host.
                self.roster.clear();
            }
            Event::Joined { host } => {
                self.attending = Some(host);
                self.catalog.clear();
                self.history = None;
                self.screen = Screen::Loading;
                return Some(Command::LoadCatalog);
            }
            Event::LeftWorkshop(reason) => {
                self.attending = None;
                self.host_shells = 0;
                self.machine = None;
                self.stage = 0;
                self.catalog.clear();
                self.error = reason;
                // The app's own sign-in, if there is one, comes back.
                self.screen = Screen::Loading;
                return Some(Command::LoadCatalog);
            }
            Event::Machine(status) => {
                self.stage = match status {
                    MachineStatus::Starting => 0,
                    MachineStatus::Downloading { .. } => 1,
                    MachineStatus::Booting => 2,
                    MachineStatus::Ready { .. } => 3,
                    MachineStatus::Saving | MachineStatus::Failed(_) => self.stage,
                };
                self.machine = Some(status);
            }
            Event::Failed(message) => {
                // A preparation still runs: other calls fail beside it, and
                // its own failure is `PreparingFailed`.
                self.error = Some(message);
                self.screen = match std::mem::take(&mut self.screen) {
                    // A workshop's first load that fails keeps the attendee in it:
                    // signing in there would not be the app's own sign-in.
                    Screen::Loading if self.attending.is_some() => Screen::Catalog,
                    // A failed sign-in or first load has nothing to show: start over.
                    Screen::Starting | Screen::SigningIn(_) | Screen::Loading => Screen::SignedOut,
                    // A refused start or read returns to where it came from.
                    Screen::OpeningRun => self.opened_from.take().unwrap_or(Screen::Catalog),
                    // A replay that cannot be played is no longer chosen.
                    recap @ Screen::Recap(_) => {
                        self.replay = None;
                        recap
                    }
                    other => other,
                };
            }
        }
        None
    }

    /// The lecture on screen and its course.
    pub fn lecture(&self) -> Option<(&CatalogCourseV1, &CatalogLectureV1)> {
        let Screen::Lecture { course, lecture } = self.screen else {
            return None;
        };
        let course = self.catalog.get(course)?;
        Some((course, course.lectures.get(lecture)?))
    }

    /// Shows another course's lectures, with none of them selected.
    pub fn open_course(&mut self, course: usize) {
        self.error = None;
        self.course = course;
        self.screen = Screen::Catalog;
    }

    /// Shows a lecture; the command loads its theory.
    pub fn open_lecture(&mut self, course: usize, lecture: usize) -> Option<Command> {
        self.error = None;
        self.course = course;
        self.theory = None;
        self.screen = Screen::Lecture { course, lecture };
        self.lecture_ref()
            .map(|at| Command::Learn(Learn::Lecture(at)))
    }

    /// The lecture on screen, as intar's routes name it.
    pub fn lecture_ref(&self) -> Option<LectureRef> {
        let (course, lecture) = self.lecture()?;
        Some(LectureRef {
            course_id: course.course_id.clone(),
            lecture_id: lecture.lecture_id.clone(),
            organization_id: course.organization_id.clone(),
        })
    }

    /// Back to the courses, reloading them: a run changes a lecture's state.
    pub fn back_to_catalog(&mut self) -> Command {
        self.error = None;
        self.screen = Screen::Catalog;
        Command::LoadCatalog
    }

    /// Starts the lecture's lab here, or opens the run it already has.
    pub fn open_run(&mut self) -> Option<Command> {
        let Screen::Lecture { course, lecture } = self.screen else {
            return None;
        };
        let (in_course, shown) = self.lecture()?;
        let command = match (&shown.active_run_id, &shown.scenario_id) {
            (Some(run_id), _) => Command::ReadRun {
                run_id: run_id.clone(),
            },
            (None, Some(scenario_id)) => Command::StartRun {
                scenario_id: scenario_id.clone(),
                organization_id: in_course.organization_id.clone(),
            },
            (None, None) => return None,
        };
        self.error = None;
        self.opened_from = Some(Screen::Lecture { course, lecture });
        self.screen = Screen::OpeningRun;
        Some(command)
    }

    /// Opens the workshop screen: the hosted workshop, the preparation under
    /// way, or the lectures to pick and the workshops kept.
    pub fn open_workshops(&mut self) {
        self.error = None;
        self.screen = Screen::Host;
    }

    /// The pick of the catalog's lecture `lecture` of course `course`, when
    /// that course may be hosted and the lecture is not waiting for images.
    fn pick(&self, course: usize, lecture: usize) -> Option<WorkshopPickV1> {
        let course = self.catalog.get(course).filter(|course| course.hostable)?;
        let lecture = course
            .lectures
            .get(lecture)
            .filter(|lecture| lecture.state != "waiting_for_scenario")?;
        Some(WorkshopPickV1 {
            organization_id: course.organization_id.clone(),
            course_id: course.course_id.clone(),
            lecture_id: lecture.lecture_id.clone(),
        })
    }

    pub fn picked(&self, course: usize, lecture: usize) -> bool {
        self.pick(course, lecture)
            .is_some_and(|pick| self.picks.contains(&pick))
    }

    /// Picks the lecture for the next workshop, or unpicks it.
    pub fn toggle_pick(&mut self, course: usize, lecture: usize) {
        let Some(pick) = self.pick(course, lecture) else {
            return;
        };
        match self.picks.iter().position(|picked| *picked == pick) {
            Some(at) => {
                self.picks.remove(at);
            }
            None if self.picks.len() < WORKSHOP_MAX_LECTURES => self.picks.push(pick),
            None => {}
        }
    }

    fn busy_hosting(&self) -> bool {
        self.hosting.is_some() || self.preparing.is_some() || self.attending.is_some()
    }

    /// Prepares the picked lectures as a workshop and serves it; none while
    /// one is served or under way.
    pub fn prepare_workshop(&mut self, title: &str) -> Option<Command> {
        if self.busy_hosting() || self.picks.is_empty() {
            return None;
        }
        self.error = None;
        self.preparing = Some((0, 0));
        self.screen = Screen::Host;
        Some(Command::Workshop(WorkshopCall::Prepare {
            title: title.trim().to_owned(),
            picks: self.picks.clone(),
        }))
    }

    /// Serves a kept workshop again; none while one is served or under way.
    pub fn host_saved(&mut self, id: &str) -> Option<Command> {
        if self.busy_hosting() {
            return None;
        }
        self.error = None;
        self.preparing = Some((0, 0));
        self.screen = Screen::Host;
        Some(Command::Workshop(WorkshopCall::Host { id: id.to_owned() }))
    }

    pub fn open_history(&mut self) -> Command {
        self.error = None;
        self.screen = Screen::History;
        Command::History(History::List)
    }

    /// Opens an active run from the runs page.
    pub fn resume(&mut self, run_id: &str) -> Command {
        self.error = None;
        self.opened_from = Some(Screen::History);
        self.screen = Screen::OpeningRun;
        Command::ReadRun {
            run_id: run_id.to_owned(),
        }
    }

    /// Shows a run's recap; the command loads it.
    pub fn open_recap(&mut self, run_id: &str) -> Command {
        self.error = None;
        self.recap = None;
        self.replay = None;
        self.screen = Screen::Recap(run_id.to_owned());
        Command::History(History::Recap {
            run_id: run_id.to_owned(),
        })
    }

    /// Chooses a replay part of the recap on screen; the command fetches it.
    pub fn play(&mut self, artifact_id: &str) -> Option<Command> {
        let Screen::Recap(run_id) = &self.screen else {
            return None;
        };
        self.error = None;
        self.replay = Some(artifact_id.to_owned());
        Some(Command::History(History::Replay {
            run_id: run_id.clone(),
            artifact_id: artifact_id.to_owned(),
        }))
    }

    /// Whether a fetched recording is the replay part chosen on screen.
    pub fn playing(&self, run_id: &str, artifact_id: &str) -> bool {
        matches!(&self.screen, Screen::Recap(shown) if shown == run_id)
            && self.replay.as_deref() == Some(artifact_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn course(lectures: Vec<CatalogLectureV1>) -> CatalogCourseV1 {
        CatalogCourseV1 {
            course_id: "c".into(),
            organization_id: Some("org-1".into()),
            organization_name: None,
            title: "Web".into(),
            summary: String::new(),
            body_markdown: String::new(),
            sequential: false,
            lectures,
            hostable: true,
        }
    }

    fn lecture(scenario_id: Option<&str>, active_run_id: Option<&str>) -> CatalogLectureV1 {
        CatalogLectureV1 {
            lecture_id: "l".into(),
            title: "Serve".into(),
            summary: String::new(),
            category: String::new(),
            tags: vec![],
            difficulty: None,
            estimated_minutes: None,
            scenario_id: scenario_id.map(str::to_owned),
            state: "available".into(),
            active_run_id: active_run_id.map(str::to_owned),
        }
    }

    fn run(active: bool) -> LocalRunV1 {
        LocalRunV1 {
            extra_authorized_keys: Vec::new(),
            run_id: "run-1".into(),
            scenario_id: "intar/web".into(),
            state: "provisioning".into(),
            active,
            user_id: None,
            execution_id: None,
            generation: None,
            machines: vec![],
        }
    }

    #[test]
    fn follows_a_sign_in_to_the_catalog_and_back() {
        let mut state = State::default();
        assert_eq!(state.screen, Screen::Starting);
        // No stored sign-in.
        state.apply(Event::SignedOut);
        assert_eq!(state.screen, Screen::SignedOut);
        assert!(
            state
                .apply(Event::SignInStarted("https://intar.dev/x".into()))
                .is_none()
        );
        assert_eq!(
            state.screen,
            Screen::SigningIn("https://intar.dev/x".into())
        );
        assert_eq!(state.apply(Event::SignedIn), Some(Command::LoadCatalog));
        assert_eq!(state.screen, Screen::Loading);
        state.apply(Event::Catalog(vec![]));
        assert_eq!(state.screen, Screen::Catalog);

        // A failure with the catalog on screen keeps it; the message shows above it.
        state.apply(Event::Failed("offline".into()));
        assert_eq!(
            (&state.screen, state.error.as_deref()),
            (&Screen::Catalog, Some("offline"))
        );
        state.apply(Event::SignedOut);
        assert_eq!(
            (&state.screen, state.error.as_deref()),
            (&Screen::SignedOut, None)
        );

        // A failed sign-in returns to the start with its message.
        state.apply(Event::SignInStarted("u".into()));
        state.apply(Event::Failed(
            "the browser's answer does not belong to this sign-in".into(),
        ));
        assert_eq!(state.screen, Screen::SignedOut);
        assert!(state.error.is_some());

        // A keychain that cannot be read at launch: signed out, with the reason.
        let mut state = State::default();
        state.apply(Event::Failed("keychain locked".into()));
        assert_eq!(state.screen, Screen::SignedOut);
        assert_eq!(state.error.as_deref(), Some("keychain locked"));
    }

    #[test]
    fn opens_a_lecture_and_its_run() {
        let mut state = State::default();
        state.apply(Event::SignedIn);
        state.apply(Event::Catalog(vec![course(vec![
            lecture(Some("intar/web"), None),
            lecture(Some("intar/dns"), Some("run-9")),
            lecture(None, None),
        ])]));

        // A lecture with a lab and no run starts one, in its course's organization.
        state.open_lecture(0, 0);
        assert_eq!(
            state.open_run(),
            Some(Command::StartRun {
                scenario_id: "intar/web".into(),
                organization_id: Some("org-1".into())
            })
        );
        assert_eq!(state.screen, Screen::OpeningRun);
        // The server refuses: back on the lecture, with the reason.
        state.apply(Event::Failed(
            "no machine images exist for this computer's architecture yet".into(),
        ));
        assert_eq!(
            state.screen,
            Screen::Lecture {
                course: 0,
                lecture: 0
            }
        );
        assert!(state.error.is_some());

        // The server accepts: the run is on screen until the learner leaves it.
        state.open_run();
        state.apply(Event::Run(run(true)));
        assert_eq!(state.screen, Screen::Run(run(true)));
        state.apply(Event::Catalog(vec![]));
        assert_eq!(
            state.screen,
            Screen::Run(run(true)),
            "a reload does not close the run"
        );
        state.apply(Event::Run(run(false)));
        assert_eq!(state.back_to_catalog(), Command::LoadCatalog);
        assert_eq!(state.screen, Screen::Catalog);

        // News about a run arrives while the learner is elsewhere: they stay there.
        let mut state = State::default();
        state.apply(Event::SignedIn);
        state.apply(Event::Catalog(vec![]));
        state.apply(Event::Run(run(false)));
        assert_eq!(state.screen, Screen::Catalog);

        // The machine's status belongs to the run on screen and goes with it.
        let mut state = State {
            screen: Screen::OpeningRun,
            ..State::default()
        };
        state.apply(Event::Run(run(true)));
        state.apply(Event::Machine(MachineStatus::Booting));
        state.apply(Event::Machine(MachineStatus::Failed("no disk".into())));
        assert_eq!(state.stage, 2, "a failure keeps the stage it happened in");
        state.apply(Event::Machine(MachineStatus::Booting));
        state.apply(Event::Run(run(true)));
        assert_eq!(
            state.machine,
            Some(MachineStatus::Booting),
            "a re-read keeps it"
        );
        state.apply(Event::Machine(MachineStatus::Ready {
            passed: 1,
            tasks: 3,
        }));
        assert_eq!(state.stage, 3);
        state.apply(Event::Run(run(false)));
        assert_eq!(state.machine, None, "an ended run has no machine");
        assert_eq!(state.stage, 0);

        let mut state = State::default();
        state.apply(Event::SignedIn);
        state.apply(Event::Catalog(vec![course(vec![
            lecture(Some("intar/dns"), Some("run-9")),
            lecture(None, None),
        ])]));
        // A lecture that already has a run opens that run instead of starting one.
        state.apply(Event::Catalog(vec![course(vec![
            lecture(Some("intar/dns"), Some("run-9")),
            lecture(None, None),
        ])]));
        state.open_lecture(0, 0);
        assert_eq!(
            state.open_run(),
            Some(Command::ReadRun {
                run_id: "run-9".into()
            })
        );
        // A lecture without a lab has nothing to run.
        state.open_lecture(0, 1);
        assert_eq!(state.open_run(), None);
        assert_eq!(
            state.screen,
            Screen::Lecture {
                course: 0,
                lecture: 1
            }
        );

        // The lecture on screen vanished from a reloaded catalog: back to the courses.
        state.apply(Event::Catalog(vec![]));
        assert_eq!(state.screen, Screen::Catalog);
    }

    fn theory(lecture_id: &str, state: &str) -> LocalLectureAnswerV1 {
        LocalLectureAnswerV1 {
            protocol: 1,
            locked: false,
            lecture: Some(subspace::contract::LocalLectureV1 {
                course_id: "c".into(),
                lecture_id: lecture_id.into(),
                title: "Serve".into(),
                body_markdown: "# Serve".into(),
                ordinal: 1,
                count: 1,
                state: state.into(),
            }),
        }
    }

    fn learning(run_id: &str) -> LocalRunLearningV1 {
        LocalRunLearningV1 {
            run_id: run_id.into(),
            lecture_title: None,
            lecture_markdown: String::new(),
            solved: false,
            checks: vec![],
            hints: vec![],
            solution: subspace::contract::LocalRunSolutionV1 {
                unlocked: false,
                assisted: false,
                revealed: false,
                body_markdown: None,
            },
        }
    }

    #[test]
    fn a_lecture_loads_its_theory_and_a_read_one_reloads_the_catalog() {
        let mut state = State::default();
        state.apply(Event::SignedIn);
        state.apply(Event::Catalog(vec![course(vec![lecture(None, None)])]));
        assert_eq!(
            state.open_lecture(0, 0),
            Some(Command::Learn(Learn::Lecture(LectureRef {
                course_id: "c".into(),
                lecture_id: "l".into(),
                organization_id: Some("org-1".into()),
            })))
        );
        // An answer about another lecture is not this one's theory.
        assert_eq!(
            state.apply(Event::Lecture(theory("other", "available"))),
            None
        );
        assert_eq!(state.theory, None);
        assert_eq!(state.apply(Event::Lecture(theory("l", "available"))), None);
        assert!(state.theory.is_some());
        // Marked as read: the catalog still says available, so it reloads.
        assert_eq!(
            state.apply(Event::Lecture(theory("l", "completed"))),
            Some(Command::LoadCatalog)
        );
        // Opening a lecture forgets the last one's theory.
        state.open_lecture(0, 0);
        assert_eq!(state.theory, None);
    }

    #[test]
    fn learning_belongs_to_the_run_on_screen() {
        let mut state = State {
            screen: Screen::OpeningRun,
            error: Some("Could not reveal".into()),
            ..State::default()
        };
        state.apply(Event::Learning(learning("run-1")));
        assert_eq!(state.learning, None, "no run on screen yet");
        state.apply(Event::Run(run(true)));
        state.error = Some("Could not reveal".into());
        state.apply(Event::Learning(learning("run-2")));
        assert_eq!(state.learning, None, "another run's");
        state.apply(Event::Learning(learning("run-1")));
        assert_eq!(state.learning, Some(learning("run-1")));
        assert!(state.error.is_some(), "a refresh keeps what was said");
        // A re-read keeps it; another run opening drops it.
        state.apply(Event::Run(run(true)));
        assert!(state.learning.is_some());
        let mut other = run(true);
        other.run_id = "run-2".into();
        state.screen = Screen::OpeningRun;
        state.apply(Event::Run(other));
        assert_eq!(state.learning, None);
    }

    #[test]
    fn an_update_is_offered_beside_whatever_is_on_screen_and_a_failed_one_says_why() {
        let mut state = State {
            screen: Screen::Catalog,
            error: Some("an earlier failure".into()),
            ..State::default()
        };
        // An offer changes neither the screen nor what was said before it.
        assert_eq!(state.apply(Event::Update(Some("0.2.0".into()))), None);
        assert_eq!(state.update.as_deref(), Some("0.2.0"));
        assert_eq!(state.screen, Screen::Catalog);
        assert_eq!(state.error.as_deref(), Some("an earlier failure"));

        // A failed install is said, the offer stays, and the screen too.
        state.updating = true;
        state.apply(Event::UpdateFailed("The app was not updated.".into()));
        assert!(!state.updating);
        assert_eq!(state.error.as_deref(), Some("The app was not updated."));
        assert_eq!(state.update.as_deref(), Some("0.2.0"));
        assert_eq!(state.screen, Screen::Catalog);

        // No offer any more.
        state.apply(Event::Update(None));
        assert_eq!(state.update, None);
    }

    fn summary(
        run_id: &str,
        org: Option<&str>,
        activity: &str,
        created_at: i64,
    ) -> LocalRunSummaryV1 {
        LocalRunSummaryV1 {
            run_id: run_id.into(),
            scenario_id: "intar/web".into(),
            organization_id: org.map(str::to_owned),
            title: "Serve".into(),
            local: true,
            active: activity == "foreground",
            outcome: "succeeded".into(),
            activity: activity.into(),
            created_at,
            finished_at: None,
            solved_at: None,
            solve_duration_ms: None,
            solution_assisted: false,
            has_replay: false,
        }
    }

    #[test]
    fn runs_group_like_the_websites_runs_page() {
        let runs = vec![
            summary("b", None, "settled", 2),
            summary("live", None, "foreground", 9),
            summary("saving", None, "background", 8),
            summary("a", None, "settled", 1),
            summary("org", Some("org-1"), "settled", 5),
            summary("c", None, "settled", 3),
        ];
        let groups = group_runs(&runs);
        let ids = |list: &[&LocalRunSummaryV1]| {
            list.iter()
                .map(|run| run.run_id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&groups.active), ["live"]);
        assert_eq!(ids(&groups.finishing), ["saving"]);
        // Another organization's scenario of the same id is its own group,
        // and the newest group comes first.
        assert_eq!(groups.past.len(), 2);
        let attempts: Vec<_> = groups.past[1]
            .attempts
            .iter()
            .map(|(attempt, run)| (*attempt, run.run_id.as_str()))
            .collect();
        assert_eq!(attempts, [(3, "c"), (2, "b"), (1, "a")]);
        assert_eq!(groups.past[0].attempts[0].1.run_id, "org");
    }

    fn recap(run_id: &str) -> LocalRunRecapV1 {
        LocalRunRecapV1 {
            run_id: run_id.into(),
            scenario_id: "intar/web".into(),
            title: "Serve".into(),
            kind: "solved".into(),
            heading: "Solved".into(),
            description: String::new(),
            solve_duration_ms: None,
            hints_revealed: 0,
            solution_used: false,
            checks: vec![],
            replay: "ready".into(),
            replay_parts: vec![],
        }
    }

    #[test]
    fn a_recap_and_its_replay_belong_to_the_run_on_screen() {
        let mut state = State::default();
        assert_eq!(
            state.open_recap("run-1"),
            Command::History(History::Recap {
                run_id: "run-1".into()
            })
        );
        state.apply(Event::Recap(recap("run-2")));
        assert_eq!(state.recap, None, "another run's");
        state.apply(Event::Recap(recap("run-1")));
        assert!(state.recap.is_some());

        assert!(state.play("cast-1").is_some());
        assert!(state.playing("run-1", "cast-1"));
        assert!(!state.playing("run-2", "cast-1"));
        // A refused fetch keeps the recap and unchooses the part.
        state.apply(Event::Failed("Replay unavailable.".into()));
        assert_eq!(state.screen, Screen::Recap("run-1".into()));
        assert_eq!(state.replay, None);

        // Leaving drops answers for it; the history page lists the runs.
        assert_eq!(state.open_history(), Command::History(History::List));
        state.apply(Event::Recap(recap("run-1")));
        assert_eq!(state.screen, Screen::History);
        assert!(state.play("cast-1").is_none(), "no recap on screen");
        state.apply(Event::History(vec![summary("a", None, "settled", 1)]));
        assert_eq!(state.history.as_ref().map(Vec::len), Some(1));

        // A refused resume returns to the runs page.
        assert_eq!(
            state.resume("run-9"),
            Command::ReadRun {
                run_id: "run-9".into()
            }
        );
        state.apply(Event::Failed("gone".into()));
        assert_eq!(state.screen, Screen::History);
    }

    #[test]
    fn a_host_picks_prepares_serves_and_stops() {
        let mut waiting = lecture(Some("acme/db"), None);
        waiting.lecture_id = "db".into();
        waiting.state = "waiting_for_scenario".into();
        let mut state = State {
            catalog: vec![course(vec![lecture(Some("acme/web"), None), waiting])],
            screen: Screen::Catalog,
            ..State::default()
        };
        state.open_workshops();
        assert_eq!(state.screen, Screen::Host);
        // Nothing picked, nothing to prepare; a lecture waiting for its
        // images cannot be picked.
        assert_eq!(state.prepare_workshop("Friday"), None);
        state.toggle_pick(0, 1);
        assert!(!state.picked(0, 1));
        state.toggle_pick(0, 0);
        assert!(state.picked(0, 0));
        let pick = WorkshopPickV1 {
            organization_id: Some("org-1".into()),
            course_id: "c".into(),
            lecture_id: "l".into(),
        };
        assert_eq!(
            state.prepare_workshop(" Friday "),
            Some(Command::Workshop(WorkshopCall::Prepare {
                title: "Friday".into(),
                picks: vec![pick],
            }))
        );
        assert_eq!(state.preparing, Some((0, 0)));
        // Progress keeps no error away; a failed preparation ends it.
        state.apply(Event::WorkshopPreparing { done: 5, total: 10 });
        // Another call that fails meanwhile leaves the preparation running,
        // so it cannot be started twice.
        state.apply(Event::Failed("offline".into()));
        assert_eq!(state.preparing, Some((5, 10)));
        assert_eq!(state.prepare_workshop("Friday"), None);
        assert_eq!(state.host_saved("w1"), None);
        state.apply(Event::PreparingFailed("refused".into()));
        assert_eq!(
            (state.preparing, state.error.as_deref()),
            (None, Some("refused"))
        );
        assert!(state.prepare_workshop("Friday").is_some());
        state.apply(Event::Hosting {
            course: "Friday".into(),
            code: "a b c d e f".into(),
            address: "10.0.0.2:4000".into(),
        });
        assert_eq!((state.preparing, state.picks.len()), (None, 0));
        assert_eq!(
            state.hosting.as_ref().map(|hosting| hosting.code.as_str()),
            Some("a b c d e f")
        );
        // A kept workshop is listed, and not hosted beside the one served.
        let saved = SavedWorkshop {
            id: "w1".into(),
            title: "Friday".into(),
            lectures: 1,
        };
        state.apply(Event::Saved(vec![saved.clone()]));
        assert_eq!(state.saved, [saved]);
        assert_eq!(state.host_saved("w1"), None);
        // Signing out stops serving: the next account sees none of it.
        let mut signed_out = State {
            hosting: state.hosting.clone(),
            ..State::default()
        };
        signed_out.apply(Event::SignedOut);
        assert_eq!(signed_out.hosting, None);
        // Stopped, the screen offers the next one: a kept one, even signed out.
        state.apply(Event::HostingStopped);
        assert_eq!(
            (state.hosting.clone(), state.screen.clone()),
            (None, Screen::Host)
        );
        let mut offline = State {
            screen: Screen::SignedOut,
            ..State::default()
        };
        assert_eq!(
            offline.host_saved("w1"),
            Some(Command::Workshop(WorkshopCall::Host { id: "w1".into() }))
        );
        assert_eq!(offline.screen, Screen::Host);
        // A course the learner may not host offers nothing to pick.
        state.catalog[0].hostable = false;
        state.toggle_pick(0, 0);
        assert!(state.picks.is_empty());
    }

    #[test]
    fn an_attendee_joins_and_is_sent_home() {
        let mut state = State {
            catalog: vec![course(vec![])],
            screen: Screen::Join,
            ..State::default()
        };
        assert_eq!(
            state.apply(Event::Joined {
                host: "10.0.0.2:4000".into()
            }),
            Some(Command::LoadCatalog)
        );
        assert_eq!(
            (state.attending.as_deref(), state.catalog.len()),
            (Some("10.0.0.2:4000"), 0)
        );
        // A first load the host fails stays in the workshop, not at Sign in.
        state.apply(Event::Failed("busy".into()));
        assert_eq!(state.screen, Screen::Catalog);
        assert_eq!(
            state.apply(Event::LeftWorkshop(Some("ended".into()))),
            Some(Command::LoadCatalog)
        );
        // Why the workshop ended outlasts the catalog that loads after it.
        state.apply(Event::Catalog(vec![]));
        assert_eq!(
            (state.attending.clone(), state.error.as_deref()),
            (None, Some("ended"))
        );
    }
}

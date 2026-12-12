//! The Settings window (Intar ▸ Settings…, ⌘,): the account, the appearance,
//! updates, and what the app keeps on disk.
//!
//! It holds no state of the app's own: it reads the main window's [`Jumper`]
//! and asks its engine, so both windows always say the same.

use gpui::prelude::*;
use gpui::{
    App, Bounds, ClickEvent, Context, Div, Entity, FontWeight, Global, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Stateful, Subscription, TitlebarOptions, WeakEntity, Window,
    WindowBounds, WindowHandle, WindowOptions, div, point, px, rgb, size,
};

use super::kit::{self, Kind, Size};
use super::text_input::TextInput;
use super::theme::{self, Palette, palette};
use crate::settings::{Appearance, Settings};
use crate::state::{Command, State, StorageCall, WorkshopCall};
use crate::{Jumper, OWN_TITLE_BAR, megabytes};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    Account,
    Appearance,
    Updates,
    Storage,
}

impl Section {
    const ALL: [Section; 4] = [
        Section::Account,
        Section::Appearance,
        Section::Updates,
        Section::Storage,
    ];

    fn name(self) -> &'static str {
        match self {
            Section::Account => "Account",
            Section::Appearance => "Appearance",
            Section::Updates => "Updates",
            Section::Storage => "Storage & workshops",
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Section::Account => "user",
            Section::Appearance => "sun",
            Section::Updates => "refresh",
            Section::Storage => "hard-drive",
        }
    }

    fn id(self) -> &'static str {
        match self {
            Section::Account => "settings-account",
            Section::Appearance => "settings-appearance",
            Section::Updates => "settings-updates",
            Section::Storage => "settings-storage",
        }
    }
}

/// A delete in Settings, asked whether it is meant.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Deleting {
    Labs,
    Workshops,
}

/// Keep requests for the same window together while GPUI opens it.
#[derive(Clone, Copy)]
enum Open {
    Opening(Section),
    Ready(WindowHandle<SettingsWindow>),
}

impl Global for Open {}

pub struct SettingsWindow {
    main: WeakEntity<Jumper>,
    section: Section,
    name: Entity<TextInput>,
    deleting: Option<Deleting>,
    /// The left button went down on the title bar: a move now drags the window.
    moving: bool,
    _subscriptions: Vec<Subscription>,
}

/// Brings the Settings window forward, at `section` when given, opening it
/// if none is open.
///
/// Deferred: ⌘, pressed in Settings itself arrives while that window is being
/// updated, when it cannot be reached and would be opened a second time.
pub fn open(main: &Entity<Jumper>, section: Option<Section>, cx: &mut App) {
    let main = main.clone();
    cx.defer(move |cx| open_now(&main, section, cx));
}

fn open_now(main: &Entity<Jumper>, section: Option<Section>, cx: &mut App) {
    match cx.try_global::<Open>().copied() {
        Some(Open::Opening(pending)) => {
            cx.set_global(Open::Opening(section.unwrap_or(pending)));
            return;
        }
        Some(Open::Ready(handle)) => {
            let shown = handle.update(cx, |settings, window, cx| {
                settings.show(section.unwrap_or(settings.section), cx);
                window.activate_window();
            });
            if shown.is_ok() {
                return;
            }
        }
        None => {}
    }
    let bounds = Bounds::centered(None, size(px(720.), px(500.)), cx);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        titlebar: Some(TitlebarOptions {
            title: Some("Settings".into()),
            appears_transparent: OWN_TITLE_BAR,
            traffic_light_position: Some(point(px(16.), px(15.))),
        }),
        app_owns_titlebar_drag: OWN_TITLE_BAR,
        is_resizable: false,
        is_minimizable: false,
        ..Default::default()
    };
    let main = main.clone();
    cx.set_global(Open::Opening(section.unwrap_or(Section::Account)));
    let opened = cx.open_window(options, move |window, cx| {
        let view = cx.new(|cx| SettingsWindow::new(&main, cx));
        theme::apply(window, cx);
        window.activate_window();
        view
    });
    cx.spawn(async move |cx| {
        let result = opened.await;
        cx.update(|cx| {
            let Open::Opening(section) = cx.remove_global::<Open>() else {
                return;
            };
            if let Ok(handle) = result {
                cx.set_global(Open::Ready(handle));
                let _ = handle.update(cx, |settings, _, cx| {
                    settings.show(section, cx);
                });
            }
        });
    })
    .detach();
}

impl SettingsWindow {
    fn new(main: &Entity<Jumper>, cx: &mut Context<Self>) -> Self {
        let name = cx.new(|cx| TextInput::new("Your name", false, 1, cx));
        let saved = cx
            .try_global::<Settings>()
            .and_then(|settings| settings.name.clone())
            .unwrap_or_default();
        name.update(cx, |input, cx| input.set_text(saved, cx));
        let subscriptions = vec![
            // The app's state changed: say what it says now.
            cx.observe(main, |_, _, cx| cx.notify()),
            // The name is kept as it is typed.
            cx.observe(&name, |_, name, cx| {
                let typed = name.read(cx).text().trim().to_owned();
                let mut settings = cx.try_global::<Settings>().cloned().unwrap_or_default();
                let next = (!typed.is_empty()).then_some(typed);
                if settings.name != next {
                    settings.name = next;
                    let _ = settings.save();
                    cx.set_global(settings);
                }
            }),
        ];
        Self {
            main: main.downgrade(),
            section: Section::Account,
            name,
            deleting: None,
            moving: false,
            _subscriptions: subscriptions,
        }
    }

    fn show(&mut self, section: Section, cx: &mut Context<Self>) {
        self.section = section;
        self.deleting = None;
        if section == Section::Storage {
            self.send(Command::Storage(StorageCall::Measure), cx);
        }
        cx.notify();
    }

    fn send(&self, command: Command, cx: &mut Context<Self>) {
        if let Some(main) = self.main.upgrade() {
            main.read(cx).send(command);
        }
    }

    fn on_click(
        element: Stateful<Div>,
        cx: &Context<Self>,
        act: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> Stateful<Div> {
        element.on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            act(this, window, cx);
            cx.notify();
        }))
    }

    fn title_bar(&self, p: &Palette, cx: &Context<Self>) -> Stateful<Div> {
        div()
            .id("settings-title-bar")
            // As the main window's title bar: a press and a move drag the window.
            .when(OWN_TITLE_BAR, |bar| {
                bar.on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _: &MouseDownEvent, _, _| this.moving = true),
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|this, _: &MouseUpEvent, _, _| this.moving = false),
                )
                .on_mouse_down_out(
                    cx.listener(|this, _: &MouseDownEvent, _, _| this.moving = false),
                )
                .on_mouse_move(cx.listener(
                    |this, _: &MouseMoveEvent, window, _| {
                        if std::mem::take(&mut this.moving) {
                            window.start_window_move();
                        }
                    },
                ))
            })
            .h(px(46.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .text_size(px(13.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(p.text))
            .child(self.section.name())
    }

    fn sidebar(&self, p: &Palette, cx: &Context<Self>) -> Div {
        div()
            .w(px(200.))
            .flex_none()
            .flex()
            .flex_col()
            .gap_1()
            .px_3()
            .children(Section::ALL.map(|section| {
                let on = section == self.section;
                let item = div()
                    .id(section.id())
                    .debug_selector(move || section.id().to_owned())
                    .h(px(32.))
                    .px(px(10.))
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .rounded_lg()
                    .cursor_pointer()
                    .text_size(px(13.))
                    .font_weight(FontWeight::MEDIUM)
                    .child(kit::icon(
                        section.icon(),
                        15.,
                        if on { p.accent } else { p.muted },
                    ))
                    .child(section.name());
                let item = if on {
                    item.bg(rgb(p.panel))
                        .border_1()
                        .border_color(rgb(p.border))
                        .shadow_sm()
                } else {
                    let hover = p.border;
                    item.text_color(rgb(p.muted))
                        .hover(move |style| style.bg(rgb(hover)))
                };
                Self::on_click(item, cx, move |this, _, cx| this.show(section, cx))
            }))
    }

    /// One row of a group: what it is on the left, its control on the right.
    fn row(
        p: &Palette,
        first: bool,
        title: &str,
        detail: Option<String>,
        control: impl IntoElement,
    ) -> Div {
        div()
            .flex()
            .items_center()
            .gap_4()
            .px_4()
            .py(px(12.))
            .when(!first, |row| row.border_t_1())
            .border_color(rgb(p.border))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::MEDIUM)
                            .child(title.to_owned()),
                    )
                    .children(detail.map(|detail| kit::meta(p, detail))),
            )
            .child(control)
    }

    fn group(p: &Palette, heading: &'static str, rows: impl IntoIterator<Item = Div>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(kit::label(p, heading))
            .child(kit::card(p).children(rows))
    }

    fn account(&self, p: &Palette, state: &State, host: String, cx: &Context<Self>) -> Div {
        // The app's own sign-in waits while it attends: signing out there
        // would only leave the workshop.
        if let Some(workshop) = &state.attending {
            return Self::group(
                p,
                "Account",
                [Self::row(
                    p,
                    true,
                    &format!("In a workshop at {workshop}"),
                    Some("Leave the workshop to use your own account again.".to_owned()),
                    div(),
                )],
            );
        }
        if state.signed_in {
            let sign_out = kit::button(
                p,
                "settings-sign-out",
                Kind::Outline,
                Size::Small,
                None,
                "Sign out",
                None,
            );
            Self::group(
                p,
                "Account",
                [Self::row(
                    p,
                    true,
                    &format!("Signed in to {host}"),
                    Some("Your runs, courses and workshops come from this account.".to_owned()),
                    Self::on_click(sign_out, cx, |this, _, cx| this.send(Command::SignOut, cx)),
                )],
            )
        } else {
            let sign_in = kit::button(
                p,
                "settings-sign-in",
                Kind::Primary,
                Size::Small,
                None,
                "Sign in",
                None,
            );
            Self::group(
                p,
                "Account",
                [Self::row(
                    p,
                    true,
                    "Not signed in",
                    Some(format!("Sign in to {host} in the browser.")),
                    Self::on_click(sign_in, cx, |this, _, cx| this.send(Command::SignIn, cx)),
                )],
            )
        }
    }

    fn appearance(&self, p: &Palette, cx: &Context<Self>) -> Div {
        let chosen = cx
            .try_global::<Settings>()
            .map_or(Appearance::System, |settings| settings.appearance);
        let choice = |appearance: Appearance, id: &'static str, label: &'static str| {
            let on = appearance == chosen;
            let segment = div()
                .id(id)
                .debug_selector(move || id.to_owned())
                .px_3()
                .py(px(5.))
                .rounded_md()
                .cursor_pointer()
                .text_size(px(13.))
                .font_weight(FontWeight::MEDIUM)
                .child(label);
            let segment = if on {
                segment.bg(rgb(p.panel)).shadow_sm().text_color(rgb(p.text))
            } else {
                segment.text_color(rgb(p.muted))
            };
            Self::on_click(segment, cx, move |_, window, cx| {
                let mut settings = cx.try_global::<Settings>().cloned().unwrap_or_default();
                settings.appearance = appearance;
                let _ = settings.save();
                cx.set_global(settings);
                theme::apply(window, cx);
            })
        };
        let control = div()
            .flex()
            .p(px(3.))
            .gap(px(2.))
            .rounded_lg()
            .bg(rgb(p.subtle))
            .child(choice(Appearance::System, "appearance-system", "System"))
            .child(choice(Appearance::Light, "appearance-light", "Light"))
            .child(choice(Appearance::Dark, "appearance-dark", "Dark"));
        Self::group(
            p,
            "Appearance",
            [Self::row(
                p,
                true,
                "Theme",
                Some("System follows macOS as it switches between light and dark.".to_owned()),
                control,
            )],
        )
    }

    fn updates(&self, p: &Palette, state: &State, cx: &Context<Self>) -> Div {
        let version = concat!("Intar ", env!("CARGO_PKG_VERSION"));
        let (detail, control) = match (&state.update, state.updating, state.checking_update) {
            (_, true, _) => ("Installing the update…".to_owned(), None),
            (_, _, true) => ("Checking for updates…".to_owned(), None),
            (Some(next), _, _) => {
                let install = kit::button(
                    p,
                    "settings-install",
                    Kind::Primary,
                    Size::Small,
                    None,
                    "Install and restart",
                    None,
                );
                (
                    format!("Version {next} is available."),
                    Some(Self::on_click(install, cx, |this, _, cx| {
                        if let Some(main) = this.main.upgrade() {
                            main.update(cx, |jumper, cx| {
                                jumper.state.updating = true;
                                jumper.send(Command::InstallUpdate);
                                cx.notify();
                            });
                        }
                    })),
                )
            }
            (None, _, _) => {
                let check = kit::button(
                    p,
                    "settings-check",
                    Kind::Outline,
                    Size::Small,
                    None,
                    "Check for updates",
                    None,
                );
                (
                    if state.update_checked {
                        "Intar is up to date."
                    } else {
                        "Updates install themselves when you choose."
                    }
                    .to_owned(),
                    Some(Self::on_click(check, cx, |this, _, cx| {
                        if let Some(main) = this.main.upgrade() {
                            main.update(cx, |jumper, cx| {
                                let check = jumper.state.check_update();
                                jumper.send(check);
                                cx.notify();
                            });
                        }
                    })),
                )
            }
        };
        Self::group(
            p,
            "Updates",
            [Self::row(
                p,
                true,
                version,
                Some(detail),
                div().children(control),
            )],
        )
    }

    fn storage(&self, p: &Palette, state: &State, cx: &Context<Self>) -> Div {
        let usage = state.storage;
        let amount = |bytes: Option<u64>| bytes.map_or_else(|| "Measuring…".to_owned(), megabytes);
        let delete = |which: Deleting, id: &'static str, confirm: &'static str| {
            if self.deleting == Some(which) {
                let keep = kit::button(
                    p,
                    "storage-keep",
                    Kind::Outline,
                    Size::Small,
                    None,
                    "Keep",
                    None,
                );
                let sure = kit::button(p, id, Kind::Danger, Size::Small, None, confirm, None);
                div()
                    .flex()
                    .gap_2()
                    .child(Self::on_click(keep, cx, |this, _, _| this.deleting = None))
                    .child(Self::on_click(sure, cx, move |this, _, cx| {
                        this.deleting = None;
                        let call = match which {
                            Deleting::Labs => StorageCall::DeleteLabs,
                            Deleting::Workshops => StorageCall::DeleteWorkshops,
                        };
                        this.send(Command::Storage(call), cx);
                    }))
            } else {
                let ask = kit::button(p, id, Kind::QuietDanger, Size::Small, None, "Delete…", None);
                div().child(Self::on_click(ask, cx, move |this, _, _| {
                    this.deleting = Some(which)
                }))
            }
        };
        let labs = Self::row(
            p,
            true,
            "Downloaded labs",
            Some(match self.deleting {
                Some(Deleting::Labs) => "The next start of each lab downloads it again.".to_owned(),
                _ => amount(usage.map(|usage| usage.labs)),
            }),
            delete(Deleting::Labs, "delete-labs", "Delete labs"),
        );
        let workshops = Self::row(
            p,
            false,
            "Prepared workshops",
            Some(match self.deleting {
                Some(Deleting::Workshops) => "Preparing them again takes internet.".to_owned(),
                _ => format!(
                    "{} · {}",
                    crate::plural(state.saved.len(), "workshop", "workshops"),
                    amount(usage.map(|usage| usage.workshops))
                ),
            }),
            delete(Deleting::Workshops, "delete-workshops", "Delete all"),
        );
        let saved = state.saved.iter().enumerate().map(|(position, saved)| {
            let id = saved.id.clone();
            let forget = div()
                .id(("settings-forget", position))
                .debug_selector(move || format!("settings-forget-{position}"))
                .px_2()
                .py_1()
                .rounded_md()
                .cursor_pointer()
                .text_size(px(13.))
                .text_color(rgb(p.muted))
                .child("Delete");
            Self::row(
                p,
                false,
                &saved.title,
                Some(crate::plural(saved.lectures, "lecture", "lectures")),
                Self::on_click(forget, cx, move |this, _, cx| {
                    this.send(
                        Command::Workshop(WorkshopCall::Forget { id: id.clone() }),
                        cx,
                    );
                }),
            )
            .pl_8()
        });
        let name = Self::row(
            p,
            true,
            "Your name in workshops",
            Some("Joining a workshop starts with this name.".to_owned()),
            div().w(px(220.)).child(self.name.clone()),
        );
        div()
            .flex()
            .flex_col()
            .gap(px(22.))
            .child(Self::group(
                p,
                "On this computer",
                std::iter::once(labs)
                    .chain(std::iter::once(workshops))
                    .chain(saved),
            ))
            .children(
                state
                    .storage_refused
                    .clone()
                    .map(|refused| kit::failure(p, refused)),
            )
            .child(Self::group(p, "Workshops", [name]))
    }
}

impl Render for SettingsWindow {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let Some(main) = self.main.upgrade() else {
            return div();
        };
        let jumper = main.read(cx);
        let host = jumper.base.host_str().unwrap_or("intar").to_owned();
        let state = &jumper.state;
        let content = match self.section {
            Section::Account => self.account(p, state, host, cx),
            Section::Appearance => self.appearance(p, cx),
            Section::Updates => self.updates(p, state, cx),
            Section::Storage => self.storage(p, state, cx),
        };
        div()
            .when_some(theme::ui_font(cx), |root, font| root.font_family(font))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(p.canvas))
            .text_color(rgb(p.text))
            .text_size(px(14.))
            .child(self.title_bar(p, cx))
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .pb_3()
                    .child(self.sidebar(p, cx))
                    .child(
                        div()
                            .id("settings-content")
                            .flex_1()
                            .min_w_0()
                            .overflow_y_scroll()
                            .pr_5()
                            .pl_2()
                            .pb_4()
                            .child(content),
                    ),
            )
    }
}

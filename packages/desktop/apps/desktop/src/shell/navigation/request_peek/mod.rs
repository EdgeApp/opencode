//! A sidebar row's request popover: a session waiting on a question or an approval shows it
//! beside its row, answered there with the dock's own form for that session.
//!
//! The popover opens on a hover that rests on the row (`OPEN_DELAY`), a press on its status dot
//! or its row action, or Right Arrow on the focused row (`machine.rs`). It draws the dock's face
//! inside [`session_view::dock::DockScope::Peek`], so the face's calls reach the peek's own
//! `Dock` and the row's session through `App`'s scope-aware `DockHost` (`host.rs`).

pub(crate) mod host;
mod machine;
mod view;

use std::cell::Cell;
use std::rc::Rc;

use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::model::Pending;
use opencode_kit::servers::ServerKey;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{El, Spring, SpringPair, Transition, Tx, WakeKey, el};
use session_view::dock::{Dock, DockScope, with_scope};

pub(crate) use machine::Via;
use machine::{Effects, Event, Focus, Machine, State};

use super::view_model::Status;
use crate::App;

pub(crate) const OVERLAY_ID: &str = "overlay.request_peek";
const WAKE: WakeKey = WakeKey::new(0x7265_7170_6565_6b00);
/// When a footer press's page change is due ([`Then`]).
const THEN_WAKE: WakeKey = WakeKey::new(0x7265_7170_6565_6b01);
/// The status target's size, as `subagent_toggle`'s.
const TARGET: f32 = 20.0;

/// What a waiting row waits on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Waiting {
    Question,
    Approval,
}

impl Waiting {
    pub(crate) fn of(status: Status) -> Option<Waiting> {
        match status {
            Status::Question => Some(Waiting::Question),
            Status::Approval => Some(Waiting::Approval),
            _ => None,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Waiting::Question => t!("rune.navigation.request.showQuestion"),
            Waiting::Approval => t!("rune.navigation.request.showApproval"),
        }
    }
}

/// A row that can hold the popover: the key it anchors to and returns focus to, its session, and
/// the header it shows. Rows compare by anchor alone.
#[derive(Clone, Debug)]
pub(crate) struct PeekRow {
    pub anchor: Rc<str>,
    pub server: ServerKey,
    pub session: Rc<str>,
    pub title: Rc<str>,
    pub project: Rc<str>,
}

impl PartialEq for PeekRow {
    fn eq(&self, other: &Self) -> bool {
        self.anchor == other.anchor
    }
}

/// A waiting row's request, as its status target and row action draw it.
#[derive(Clone, Debug)]
pub(crate) struct Asked {
    pub kind: Waiting,
    pub row: PeekRow,
    /// Its popover is up.
    pub open: bool,
}

impl PeekRow {
    /// The anchor without the list row's `nav-row-` prefix, for the row's own control keys.
    pub(crate) fn key_tail(&self) -> &str {
        self.anchor.strip_prefix("nav-row-").unwrap_or(&self.anchor)
    }

    pub(crate) fn new(anchor: &str, server: &ServerKey, session: &str, title: &str, project: &str) -> Self {
        PeekRow { anchor: Rc::from(anchor), server: server.clone(), session: Rc::from(session), title: Rc::from(title), project: Rc::from(project) }
    }
}

/// The popover on screen, which rows and the overlay read.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Shown {
    pub row: PeekRow,
    pub via: Via,
    /// The row it moved from while open, so the surface slides from there (`view.rs`).
    pub slide: Option<Slide>,
}

/// A move between rows while the popover is up: the first frame draws the surface where it was,
/// at the old row (`from`); the next eases it to the new row (`gliding`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Slide {
    pub from: Rc<str>,
    pub gliding: bool,
}

/// The machine, written from hover handlers without dirtying anything a view reads.
#[derive(Default)]
pub(crate) struct Peek {
    machine: Machine<PeekRow>,
    /// The window's height as the popover last laid out, for the face's tallest.
    window_h: Cell<f32>,
    /// What the popover lays out around its face, as last measured (`view.rs`).
    chrome_h: Cell<f32>,
    /// A move between rows has drawn its first frame at the old row, so the glide can start.
    slide_drawn: Cell<bool>,
    /// A footer press's page change, and when it's due (`close_then`).
    then: std::cell::RefCell<Option<(f64, Option<String>, Then)>>,
    /// The sessions on a parked server whose requests this popover has asked for, so each is
    /// read once per open rather than checked out on every frame.
    asked: std::cell::RefCell<Vec<String>>,
    /// The row's parked server's sessions by id, for the face's family walks (`host.rs`).
    parked: std::cell::RefCell<host::ParkedSessions>,
    /// Right Arrow opened the popover before its request's body was read: the keyboard went to
    /// its first control, and moves to a question's answers once the face draws them (`poll`).
    owes_answers: Cell<bool>,
}

/// What Jump and Open chat do once the popover has left: opening a session settles the window
/// and a jump's reveal can commit at once, either of which would land the popover's exit in the
/// frame it starts.
#[derive(Debug)]
pub(crate) enum Then {
    Jump { server: ServerKey, session: String, link: opencode_kit::model::ToolLink },
    Open { server: ServerKey, session: Rc<str> },
}

static PEEK: Slot<Peek> = Slot::new_untracked_mut();
pub(crate) static PEEK_OPEN: Slot<Option<Shown>> = Slot::new();
/// The popover's own picks and typed answers, apart from the chat's dock.
pub(crate) static PEEK_DOCK: Slot<Dock> = Slot::new();

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&PEEK);
    builder.register_slot(&PEEK_OPEN);
    builder.register_slot(&PEEK_DOCK);
    builder.register_overlay(
        OverlayRegistration::<App>::new(OVERLAY_ID)
            .with_is_open(|s| s.kernel.slots.get(&PEEK_OPEN).is_some())
            .with_render(crate::overlays::layer::CHROME_POPUP, view::render)
            .with_key(view::key),
    );
}

/// The popover's row, untracked.
pub(crate) fn shown(s: &App) -> Option<&Shown> {
    s.kernel.slots.untracked(&PEEK_OPEN).as_ref()
}

/// Whether the popover is up beside the row keyed `anchor` (tracked, for the row's memo).
pub(crate) fn open_at(s: &App, anchor: &str) -> bool {
    s.kernel.slots.get(&PEEK_OPEN).as_ref().is_some_and(|o| &*o.row.anchor == anchor)
}

/// The pointer entered or left a row. True when the popover changed, so the caller doesn't
/// commit the hover as live-only.
pub(crate) fn hover(s: &mut App, row: &PeekRow, inside: bool, waiting: bool, tx: &mut Tx) -> bool {
    send(s, Event::RowHover { uid: row, inside, waiting }, tx)
}

pub(crate) fn press(s: &mut App, row: &PeekRow, tx: &mut Tx) {
    send(s, Event::DotPress { uid: row }, tx);
}

pub(crate) fn key_open(s: &mut App, row: &PeekRow, tx: &mut Tx) {
    send(s, Event::KeyOpen { uid: row }, tx);
}

/// Right Arrow on a focused waiting row opens its popover and puts the keyboard in it.
pub(crate) fn key_right(s: &mut App, view: &super::view_model::ListView, tx: &mut Tx) -> bool {
    let Some(uid) = tx.focused().and_then(|k| k.strip_prefix("nav-row-")) else { return false };
    let found = view.sections.iter().flat_map(|sec| &sec.rows).find_map(|r| match r {
        super::view_model::Row::Session(sr) if sr.uid() == uid && Waiting::of(sr.status).is_some() => Some(sr),
        _ => None,
    });
    let Some(sr) = found else { return false };
    let info = &sr.session;
    let row = PeekRow::new(&["nav-row-", uid].concat(), &info.server, &info.id, &info.title, &info.project_name);
    key_open(s, &row, tx);
    true
}

/// Closes the popover where it stands.
pub(super) fn close(s: &mut App, tx: &mut Tx) {
    send(s, Event::OutsidePress, tx);
}

/// Closes the popover, then does `then` once its exit has played (Jump, Open chat): 80% of the
/// popover's duration as it shrinks, longer under Reduce Motion, whose fade has a longer tail.
pub(crate) fn close_then(s: &mut App, then: Then, tx: &mut Tx) {
    close(s, tx);
    let secs = if opencode_ui::style::settled_software() {
        0.0
    } else {
        let exit = s.diag.knobs.get(&opencode_ui::popover::motion::DURATION) * 0.8;
        if *rune::Tracked::untracked(&s.appearance_state.reduced_motion) { exit * 2.0 } else { exit }
    };
    if secs <= 0.0 {
        return run_then(s, then, tx);
    }
    let due = tx.clock() + f64::from(secs);
    let from = s.active_session_id().map(str::to_owned);
    if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
        *p.then.borrow_mut() = Some((due, from, then));
    }
    tx.wake_at_key(THEN_WAKE, due);
}

fn run_then(s: &mut App, then: Then, tx: &mut Tx) {
    match then {
        Then::Jump { server, session, link } => crate::plugin_host::services::timeline_jump::jump_to_request(s, server, session, link, tx),
        Then::Open { server, session } => {
            use crate::session_menu::SessionMenuHost as _;
            s.open_session(&server, &session, tx);
        }
    }
}

/// A footer press's page change, once due. One the user overtook while the popover left (another
/// session opened, or a popover opened again) is dropped, so it never undoes their pick.
fn poll_then(s: &mut App, tx: &mut Tx) -> bool {
    let Some(p) = s.kernel.slots.try_untracked(&PEEK) else { return false };
    let due = p.then.borrow().as_ref().map(|(at, from, _)| (*at, from.as_deref() != s.active_session_id()));
    match due {
        Some((_, true)) => {
            p.then.borrow_mut().take();
            false
        }
        Some((at, false)) if tx.clock() >= at => {
            let Some((_, _, then)) = p.then.borrow_mut().take() else { return false };
            run_then(s, then, tx);
            true
        }
        Some((at, false)) => {
            tx.wake_at_key(THEN_WAKE, at);
            false
        }
        None => false,
    }
}

fn send(s: &mut App, event: Event<'_, PeekRow>, tx: &mut Tx) -> bool {
    let now = tx.clock();
    let Some(peek) = s.kernel.slots.try_get_mut_untracked(&PEEK) else { return false };
    let before = peek.machine.state.shown().cloned();
    let fx = machine::step(&mut peek.machine, event, now);
    let next = peek.machine.state.shown().cloned().zip(peek.machine.state.via()).map(|(row, via)| Shown { row, via, slide: None });
    apply(s, fx, before, next, tx)
}

fn apply(s: &mut App, fx: Effects, before: Option<PeekRow>, next: Option<Shown>, tx: &mut Tx) -> bool {
    if let Some(at) = fx.wake {
        tx.wake_at_key(WAKE, at);
    }
    let next = next.map(|mut n| {
        n.slide = match s.kernel.slots.untracked(&PEEK_OPEN) {
            Some(prev) if prev.row == n.row => prev.slide.clone(),
            // A move to another row while up slides the surface across, except where the surface
            // is keyed by row (Reduce Motion) or nothing moves (software rendering).
            Some(prev) if !*rune::Tracked::untracked(&s.appearance_state.reduced_motion) && !opencode_ui::style::settled_software() => {
                tx.wake_at_key(WAKE, tx.clock());
                if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
                    p.slide_drawn.set(false);
                }
                Some(Slide { from: prev.row.anchor.clone(), gliding: false })
            }
            _ => None,
        };
        n
    });
    let changed = s.kernel.slots.untracked(&PEEK_OPEN) != &next;
    if changed {
        // Every open and close plays the popover's own entrance and exit (`transition_shrinking`)
        // with its colours landing at once, never through the Popover knobs' instant commit. A
        // hover's timer opens and closes it with no input in the window, which would land at once.
        tx.animated();
        tx.color_motion(Spring::NONE);
        if next.is_none() {
            s.kernel.slots.get_mut(&PEEK_DOCK).clear_rendered();
        }
        if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
            // A popover opening again overtakes a footer press still waiting on the last one's exit.
            if next.is_some() {
                p.then.borrow_mut().take();
            }
            if next.as_ref().map(|n| &n.row) != s.kernel.slots.untracked(&PEEK_OPEN).as_ref().map(|o| &o.row) {
                p.asked.borrow_mut().clear();
                host::forget_parked(p);
            }
        }
        if let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
            p.owes_answers.set(false);
        }
        *s.kernel.slots.get_mut(&PEEK_OPEN) = next.clone();
    }
    match fx.focus {
        Focus::Stay => {}
        Focus::Popover => {
            // A question's keys land on its answers, as the chat's dock does (`initial_focus`);
            // an approval's on its first control.
            if let Some(o) = &next {
                let (answers, unread) = with_scope(DockScope::Peek, || {
                    (
                        session_view::dock::question::id(s).map(|_| session_view::dock::question::initial_focus(s)),
                        session_view::dock::shown(s).is_none(),
                    )
                });
                match answers {
                    Some(key) => tx.focus(key, true),
                    None => {
                        // Nothing read yet: the first control holds the keyboard until the
                        // request arrives, and a question's answers take it then (`poll`).
                        if unread && let Some(p) = s.kernel.slots.try_untracked(&PEEK) {
                            p.owes_answers.set(true);
                        }
                        tx.focus_next_in(view::surface_key(s, &o.row), true);
                    }
                }
            }
        }
        Focus::Row => {
            if let Some(row) = before {
                tx.focus(&*row.anchor, true);
            }
        }
    }
    changed
}

/// The frame's poll: the hover's timers, a row that stopped waiting, and the permission queue
/// the popover's face reads.
pub(super) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    if poll_then(s, tx) {
        return true;
    }
    // The approval's menu leaves once the face stops showing its request (answered elsewhere, the
    // popover closed or moved on), so its pick never answers a stale request.
    if let Some(id) = s.popup.tag_str().and_then(|tag| tag.strip_prefix(host::MENU_TAG))
        && !host::shows(s, id)
    {
        crate::popup::dismiss(s, tx);
    }
    let (timing, due) = s.kernel.slots.try_untracked(&PEEK).map_or((false, None), |p| match &p.machine.state {
        State::Waiting { uid, since } => (true, (tx.clock() >= since + machine::OPEN_DELAY).then(|| uid.clone())),
        State::Leaving { .. } => (true, None),
        _ => (false, None),
    });
    // A row answered elsewhere while the hover rested on it doesn't open an empty popover.
    if let Some(uid) = due
        && host::waiting(s, &uid) == (false, Vec::new())
    {
        return send(s, Event::Settled { uid: &uid }, tx);
    }
    let mut changed = timing && send(s, Event::Tick, tx);
    let Some(row) = shown(s).map(|o| o.row.clone()) else { return changed };
    // Once a move between rows has drawn the surface at the old row, it eases across.
    if shown(s).and_then(|o| o.slide.as_ref()).is_some_and(|sl| !sl.gliding) {
        if s.kernel.slots.try_untracked(&PEEK).is_some_and(|p| p.slide_drawn.replace(false)) {
            if let Some(sl) = s.kernel.slots.get_mut(&PEEK_OPEN).as_mut().and_then(|o| o.slide.as_mut()) {
                sl.gliding = true;
            }
            tx.animated();
            changed = true;
        } else {
            tx.wake_at_key(WAKE, tx.clock());
        }
    }
    let (bodies, missing) = host::waiting(s, &row);
    if !bodies && missing.is_empty() {
        return send(s, Event::Settled { uid: &row }, tx) || changed;
    }
    if host::is_active(s, &row.server) {
        for session in &missing {
            s.read_requests(session);
        }
    } else {
        // A parked server is checked out once, and only for sessions this open hasn't asked for.
        let ask: Vec<String> = s.kernel.slots.try_untracked(&PEEK).map_or_else(Vec::new, |p| {
            let mut asked = p.asked.borrow_mut();
            let ask: Vec<String> = missing.into_iter().filter(|m| !asked.contains(m)).collect();
            asked.extend(ask.iter().cloned());
            ask
        });
        if !ask.is_empty() {
            let _ = crate::servers::runtime::with_server_no_snap(s, &row.server, |s| {
                for session in &ask {
                    s.read_requests(session);
                }
            });
        }
    }
    changed |= with_scope(DockScope::Peek, || session_view::dock::permission::sync(s));
    land_owed_focus(s, &row, tx);
    changed
}

/// A keyed open that came before its request's body: once the face shows the request, a
/// question's answers take the keyboard, as they would have at the open, unless the user has
/// already taken focus out of the popover. An approval keeps the first control.
fn land_owed_focus(s: &App, row: &PeekRow, tx: &mut Tx) {
    let Some(p) = s.kernel.slots.try_untracked(&PEEK) else { return };
    if !p.owes_answers.get() {
        return;
    }
    let (shown, answers) = with_scope(DockScope::Peek, || {
        (
            session_view::dock::shown(s).is_some(),
            session_view::dock::question::id(s).map(|_| session_view::dock::question::initial_focus(s)),
        )
    });
    if !shown {
        return;
    }
    p.owes_answers.set(false);
    if let Some(key) = answers
        && tx.focus_within(&view::surface_key(s, row))
    {
        tx.focus_when_shown(key, true);
    }
}

/// What a pinned row waits on, from its family's open requests: a form is a question, else a
/// permission an approval. A request known only by id (a parked server's, before its body is
/// read) counts by its id, as the list's rows do (`source.rs`): the popover reads its body.
pub(crate) fn waiting_of(s: &App, server: &ServerKey, session: &str) -> Option<Waiting> {
    let mut out = None;
    let mut bodies = Vec::new();
    host::visit_pending(s, server, session, &mut |p| {
        match p {
            Pending::Form { .. } => {
                out = Some(Waiting::Question);
                return std::ops::ControlFlow::Break(());
            }
            Pending::Permission { .. } => out = Some(Waiting::Approval),
        }
        bodies.push(p.id().to_owned());
        std::ops::ControlFlow::Continue(())
    });
    if out == Some(Waiting::Question) {
        return out;
    }
    host::visit_request_ids(s, server, session, &mut |id| {
        if bodies.iter().any(|b| b == id) {
            std::ops::ControlFlow::Continue(())
        } else if id.starts_with("per") {
            out = Some(Waiting::Approval);
            std::ops::ControlFlow::Continue(())
        } else {
            out = Some(Waiting::Question);
            std::ops::ControlFlow::Break(())
        }
    });
    out
}

/// A waiting row's status column: its dot, inside a press target that toggles the popover.
pub(crate) fn status_target(p: &Pal, row: PeekRow, waiting: Waiting, open: bool, dot: El) -> El {
    let label = waiting.label();
    el().key(["nav-row-request-", row.key_tail()].concat())
        .role("button")
        .label_static(label)
        .help(label)
        .expanded(open)
        .focusable(true)
        .focus_inset(p)
        .size(TARGET, TARGET)
        .radius(4.0)
        .center()
        .hover(p.layer2)
        .on_press(move |s: &mut App, tx: &mut Tx| press(s, &row, tx))
        .children(held_fill(p, open))
        .child(dot)
}

/// What a target holds while its popover is up: its hover fill, as a layer under the dot that
/// fades in over 80 ms and out over 60 ms. The popover's open and close land colours at once
/// (`apply`), so a fill colour would snap when a resting hover or its leaving opens or closes it.
pub(crate) fn held_fill(p: &Pal, open: bool) -> Option<El> {
    let springs = if opencode_ui::style::settled_software() {
        SpringPair::NONE
    } else {
        SpringPair { enter: Spring::new(0.08, 0.0), exit: Spring::new(0.06, 0.0) }
    };
    open.then(|| {
        el().key("held")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .radius(4.0)
            .fill(p.layer2)
            .a11y_hidden()
            .transition(Transition::opacity().springs(springs))
    })
}

/// The held fill inside the row's action bar, which sits in an instant
/// hover group: a node mounted there while the group rests hidden mounts
/// unseen, with no transition, so it would pop in when hover intent opens
/// the popover. It stays mounted and fades its opacity instead.
pub(crate) fn held_fill_in_bar(p: &Pal, open: bool) -> El {
    let spring = if opencode_ui::style::settled_software() {
        Spring::NONE
    } else if open {
        Spring::new(0.08, 0.0)
    } else {
        Spring::new(0.06, 0.0)
    };
    el().key("held")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .radius(4.0)
        .fill(p.layer2)
        .a11y_hidden()
        .opacity(if open { 1.0 } else { 0.0 })
        .opacity_motion(spring)
}

/// Request `rid` is gone: the popover's Dock keeps nothing for it.
pub(crate) fn forget(app: &mut App, rid: &str) {
    if app.kernel.slots.try_untracked(&PEEK_DOCK).is_some_and(|d| d.has_request(rid)) {
        app.kernel.slots.get_mut(&PEEK_DOCK).forget(rid);
    }
}

/// Opens the popover on `session`'s Recent row, as a press on its dot would (the request scenes).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn scene_open(s: &mut App, session: &str) {
    let server = crate::servers::runtime::active(s).clone();
    let (title, project) = s
        .session_untracked(session)
        .map(|i| (i.title.to_string(), s.project_for_session(i).map(|p| p.name.to_string()).unwrap_or_default()))
        .unwrap_or_default();
    let anchor = ["nav-row-", &crate::tabs::session_uid(&server, session)].concat();
    let row = PeekRow::new(&anchor, &server, session, &title, &project);
    if let Some(peek) = s.kernel.slots.try_get_mut_untracked(&PEEK) {
        peek.machine.state = State::Open { uid: row.clone(), via: Via::Press };
    }
    *s.kernel.slots.get_mut(&PEEK_OPEN) = Some(Shown { row, via: Via::Press, slide: None });
}

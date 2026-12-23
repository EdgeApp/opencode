//! The popover: the session's project and title, the dock's face for its request, and Jump /
//! Open chat, on a surface that grows from the row and shrinks back to it.

use opencode_i18n::t;
use opencode_kit::model::Pending;
use opencode_ui::palette::Pal;
use opencode_ui::popover::{self, motion};
use rune::{Align, Cx, El, KeyEvent, Side, Spring, SpringPair, Transition, Tx, col, row, text};
use session_view::dock::{DockScope, Variant, with_scope};

use super::{Event, PEEK_DOCK, PEEK_OPEN, PeekRow, Shown, Slide, Via, host, send};
use crate::App;

/// The popover's width (its face lays out `host::FACE_W` inside the padding).
const W: f32 = 420.0; // dialog-size: ok (an anchored popover beside its row, not a dialog)
const PAD: f32 = 12.0;
/// The space between the surface's header, rules, face and footer.
const GAP: f32 = 10.0;
/// The surface's tallest, as a share of the window's height.
pub(super) const MAX_H: f32 = 0.7;
/// A `popover::divider`'s layout height (`rune::hairline`).
const RULE_H: f32 = 1.0;
/// The footer's buttons, until the footer has laid out.
const FOOT_H: f32 = 28.0;

/// The surface keeps one key across rows, so a switch slides it; under Reduce Motion each row
/// has its own, so a switch cross-fades it instead.
pub(super) fn surface_key(s: &App, row: &PeekRow) -> String {
    if *rune::Tracked::untracked(&s.appearance_state.reduced_motion) { ["pk-surface-", &row.anchor].concat() } else { "pk-surface".to_owned() }
}

/// The request the face shows, by id, in the face's own order (a question, a secret form, then
/// an approval), and whether it's a form rather than an approval.
fn current(s: &App) -> Option<(String, bool)> {
    let id = session_view::dock::shown(s)?;
    let approval = session_view::dock::permission::asked(s).is_some_and(|p| p.id() == id);
    Some((id, !approval))
}

pub(super) fn render(s: &App, cx: &mut Cx<App>) -> Vec<El> {
    let Some(shown) = s.kernel.slots.get(&PEEK_OPEN).clone() else { return Vec::new() };
    let p = crate::palette::pal(s.dark(cx));
    let row = &shown.row;
    host::note_heights(s, cx.window_height(), chrome_h(cx, row));
    let k = &s.diag.knobs;
    let reduced = *s.appearance_state.reduced_motion;
    let software = opencode_ui::style::settled_software();
    let (body, linked, question) = with_scope(DockScope::Peek, || body(s, &p, row));
    let label = if question { t!("session.timeline.status.waitingAnswer") } else { t!("session.timeline.status.waitingApproval") };
    let secs = k.get(&motion::DURATION);
    let spring = if software { Spring::NONE } else { Spring::new(secs, 0.0) };
    let transition = match () {
        _ if software => Transition::none(),
        _ if reduced => Transition::opacity().springs(SpringPair::new(Spring::new(secs, 0.0), Spring::new(secs * 0.8, 0.0))),
        _ => motion::transition_shrinking(k, Side::Right, Align::Start),
    };
    let surface = popover::form_surface::<App>(&p, popover::LIST, surface_key(s, row), label, spring)
        .role("dialog")
        .focusable(true)
        .tab_index(-1)
        .focus_return(&*row.anchor)
        .w(W)
        .max_h(cx.window_height() * MAX_H)
        .padding(PAD)
        .gap(GAP)
        .on_escape(|s: &mut App, tx: &mut Tx| {
            send(s, Event::Escape, tx);
        })
        .on_hover_change(|s: &mut App, inside, tx: &mut Tx| {
            if !send(s, Event::PopoverHover { inside }, tx) {
                tx.live_only();
            }
        })
        .on_focus_within_change(|s: &mut App, inside, tx: &mut Tx| {
            if inside {
                send(s, Event::Engage, tx);
            }
        })
        .transition(transition);
    let surface = place(s, surface, cx, &shown, spring)
        .child(fade(header(&p, row), ["pk-head-", &row.anchor].concat()))
        .child(popover::divider(&p, "pk-head-rule"))
        .child(body)
        .child(popover::divider(&p, "pk-foot-rule"))
        .child(footer(&p, row, linked, question));
    // A hover-opened popover closes when the pointer leaves it; one that was pressed, keyed or
    // used closes on a press outside it.
    let scrim = (shown.via != Via::Hover).then(|| {
        popover::scrim_then("pk-scrim", |s: &mut App, tx: &mut Tx| {
            send(s, Event::OutsidePress, tx);
        })
    });
    scrim.into_iter().chain(std::iter::once(surface)).collect()
}

/// The surface's height around its face: the padding, the header, the two rules, the four gaps
/// between them and the face, and the footer. The header and footer are read as laid out, so a
/// wrapped title or a larger text size is counted; until then, one line each of project and
/// title, and the buttons.
fn chrome_h(cx: &Cx<App>, row: &PeekRow) -> f32 {
    use opencode_feature_tab_preview::{PROJECT, TITLE};
    let lines = if row.project.is_empty() { TITLE.line_px() } else { PROJECT.line_px() + 4.0 + TITLE.line_px() };
    let head = cx.layout_size(&["pk-head-", &row.anchor].concat()).map_or(lines, |[_, h]| h);
    let foot = cx.layout_size("pk-foot").map_or(FOOT_H, |[_, h]| h);
    2.0 * PAD + 4.0 * GAP + 2.0 * RULE_H + head + foot
}

/// Beside the row, where the window shows it now. The surface anchors to that rect rather than
/// the row's key, so one that closes as its row moves to another section (its request settled)
/// shrinks where it stood instead of jumping after the row. After a move between rows it is
/// first drawn at the old row, then eases to the new one on its own spring.
fn place(s: &App, surface: El, cx: &Cx<App>, shown: &Shown, spring: Spring) -> El {
    let anchor = &*shown.row.anchor;
    let Some(rect) = cx.window_layout(anchor) else {
        // With no row to slide to (scrolled out, sidebar collapsed) the move has nothing to wait
        // for: it counts as drawn, so the frame poll stops waking for it.
        if shown.slide.as_ref().is_some_and(|sl| !sl.gliding) {
            host::note_slide_drawn(s);
        }
        return surface.anchored_fit(anchor, Side::Right, Align::Start, 6.0).anchored_round();
    };
    let dy = match &shown.slide {
        Some(Slide { from, gliding: false }) => cx.window_layout(from).map_or(0.0, |was| was[1] - rect[1]),
        _ => 0.0,
    };
    let glides = shown.slide.as_ref().is_some_and(|sl| sl.gliding);
    if shown.slide.as_ref().is_some_and(|sl| !sl.gliding) {
        host::note_slide_drawn(s);
    }
    surface
        .offset(0.0, dy)
        .offset_motion(if glides { spring } else { Spring::NONE })
        .anchored_rect_fit(rect, Side::Right, Align::Start, 6.0)
        .anchored_scope(anchor)
        .anchored_round()
}

fn header(p: &Pal, row: &PeekRow) -> El {
    use opencode_feature_tab_preview::{PROJECT, TITLE};
    col()
        .w_full()
        .gap(4.0)
        .children((!row.project.is_empty()).then(|| text(row.project.to_string()).key("pk-project").font(PROJECT).color(p.muted).wrap_anywhere()))
        .child(text(crate::tabs::tab_title(&row.title)).key("pk-title").font(TITLE).color(p.text).wrap_anywhere().dir(rune::Direction::Auto))
}

/// The face in its cross-fading wrapper, or the loading line while the request's body is on
/// its way; whether the request carries a link to its message; whether it's a question.
fn body(s: &App, p: &Pal, row: &PeekRow) -> (El, bool, bool) {
    let face = session_view::dock::face(s, p);
    let cur = current(s);
    let Some((face, (id, question))) = face.zip(cur) else {
        let loading = t!("common.loading");
        let line = row_line(p, loading);
        return (fade_wrap(line, "pk-loading".to_owned()), false, false);
    };
    let linked = host::pending(s, &row.session).iter().any(|r| r.id() == id && r.tool().is_some() && !matches!(r, Pending::Form { secret: Some(_), .. }));
    let key = if question { format!("pk-face-{id}-{}", s.kernel.slots.get(&PEEK_DOCK).tab) } else { format!("pk-face-{id}") };
    (fade_wrap(col().w_full().children(face), key), linked, question)
}

fn row_line(p: &Pal, loading: &'static str) -> El {
    row().w_full().h(28.0).center_y().role("status").label_static(loading)
        .child(text(loading).key("status").font(opencode_ui::style::UI).color(p.faint))
}

/// The body cross-fades by key: the old one out in 60 ms as the new one comes in over 80 ms,
/// while the surface eases its height between them.
fn fade_wrap(body: El, key: String) -> El {
    fade(body, key).w_full()
}

/// `el` keyed `key`, cross-fading with what had another key there: out in 60 ms, in over 80 ms.
/// The header (a row switch) and the Jump button (its label) change this way, as the face does.
fn fade(el: El, key: String) -> El {
    let springs = if opencode_ui::style::settled_software() {
        SpringPair::NONE
    } else {
        SpringPair { enter: Spring::new(0.08, 0.0), exit: Spring::new(0.06, 0.0) }
    };
    el.key(key).transition(Transition::opacity().springs(springs))
}

fn footer(p: &Pal, peek: &PeekRow, linked: bool, question: bool) -> El {
    let jump = linked.then(|| {
        let label = if question { t!("rune.question.jump") } else { t!("rune.permission.jump") };
        let button = session_view::dock::button(p, "pk-jump", label, Variant::Neutral, None, true).on_press(|s: &mut App, tx: &mut Tx| {
            let Some((id, _)) = with_scope(DockScope::Peek, || current(s)) else { return };
            host::jump(s, tx, &id);
        });
        fade(row().child(button), if question { "pk-jump-question" } else { "pk-jump-approval" }.to_owned())
    });
    let (server, session) = (peek.server.clone(), peek.session.clone());
    let open = session_view::dock::button(p, "pk-open", t!("rune.navigation.request.openChat"), Variant::Neutral, None, true).on_press(
        move |s: &mut App, tx: &mut Tx| {
            super::close_then(s, super::Then::Open { server: server.clone(), session: session.clone() }, tx);
        },
    );
    row().key("pk-foot").w_full().gap(8.0).justify_end().center_y().children(jump).child(open)
}

/// Keys while focus is inside the popover: the question's arrows, numbers and Enter go to the
/// popover's form, ahead of the chat's dock.
pub(super) fn key(s: &mut App, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(row) = host::shown_row(s) else { return false };
    if !tx.focus_within(&surface_key(s, &row)) {
        return false;
    }
    with_scope(DockScope::Peek, || session_view::dock::question::key(s, ev, tx))
}

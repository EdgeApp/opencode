//! Jump from a waiting question or approval to the timeline row of the message that asked it,
//! by the request's tool link (a form's `metadata.tool`, a permission's `source`).
//!
//! A waiting question has no `q-{callID}` row (the projection skips a pending or running
//! question), and an approval's call usually sits inside a turn's group, so the row is the
//! content Claude wrote just before the call: its lead-in.

use opencode_kit::model::{Message, Part, ToolLink, Transcript};
use opencode_kit::servers::ServerKey;
use rune::Tx;
use session_view::timeline::{RowContent, TurnRowKind};

use super::timeline::{Cut, RowTarget, SeekQuery, TimelineNavEvent, current_server_session, find_row_for_message, seek_in_active_session, step_nav_tx};
use crate::App;

/// The row to land on for tool call `call_id` of assistant message `message_id`, in order: the
/// call's own question row; else the last row of the turn whose content comes before the call;
/// else the message's row.
pub(crate) fn find_row_for_call(app: &App, sid: &str, message_id: &str, call_id: &str) -> Option<String> {
    let t = app.transcripts.get(sid)?;
    let rows = session_view::timeline::rows(app, t);
    let question = format!("q-{call_id}");
    if let Some(r) = rows.iter().find(|r| r.key == question) {
        return Some(r.key.clone());
    }
    if let Some(at) = call_position(t, message_id, call_id) {
        // The turn opens after the prompt (or note) that started it.
        let floor = t.messages[..at.0]
            .iter()
            .rposition(|m| matches!(m, Message::User { .. } | Message::Note { .. }))
            .map_or(0, |i| i + 1);
        let lead_in = rows.iter().rfind(|r| row_position(&r.content).is_some_and(|pos| pos.0 >= floor && pos < at));
        if let Some(r) = lead_in {
            return Some(r.key.clone());
        }
    }
    find_row_for_message(app, sid, message_id).map(|(key, _)| key)
}

/// `(message index, part index)` of the call; the message's end when the part is not loaded.
fn call_position(t: &Transcript, message_id: &str, call_id: &str) -> Option<(usize, usize)> {
    let mi = t.messages.iter().rposition(|m| matches!(m, Message::Assistant(a) if a.id == message_id))?;
    let Message::Assistant(a) = &t.messages[mi] else { return None };
    let pi = a.parts.iter().position(|p| matches!(p, Part::Tool(tp) if &*tp.id == call_id));
    Some((mi, pi.unwrap_or(a.parts.len())))
}

/// Where a turn row's content starts, as `(message index, part index)`.
fn row_position(content: &RowContent) -> Option<(usize, usize)> {
    match content {
        RowContent::TurnText { message, part, .. } => Some((*message, *part)),
        RowContent::Turn { start, detail, .. } => {
            let loc = match &detail.kind {
                TurnRowKind::Group { group, .. } => group.first().copied(),
                TurnRowKind::Events { group } | TurnRowKind::Thought { group, .. } | TurnRowKind::Calls { group, .. } => {
                    group.first().copied()
                }
                TurnRowKind::Subagent { loc } | TurnRowKind::Question { loc } | TurnRowKind::Secret { loc } => Some(*loc),
                TurnRowKind::Fallback { .. } => None,
            }?;
            Some((start + loc.entry as usize, loc.part as usize))
        }
        _ => None,
    }
}

/// Opens `session_id` on `server` as a sidebar row press does (making the server active), then
/// scrolls its timeline to the row that asked `link`'s call, paging older history when needed,
/// and pulses it.
pub fn jump_to_request(app: &mut App, server: ServerKey, session_id: String, link: ToolLink, tx: &mut Tx) {
    let target = SeekQuery {
        server,
        session: session_id,
        message_id: link.message_id,
        highlight: true,
        call_id: Some(link.call_id),
    };
    if current_server_session(app, &target.server, &target.session) {
        seek_in_active_session(app, target, tx);
        return;
    }
    use crate::session_menu::SessionMenuHost as _;
    app.open_session(&target.server, &target.session, tx);
    step_nav_tx(app, TimelineNavEvent::BeginOpening { target, now: tx.clock() }, tx);
}

/// How far below its landing place a reveal cuts a row that is out of view, as a share of the
/// viewport's height, so the glide that follows covers a visible stretch.
const LEAD: f32 = 0.5;

/// Whether placing a row glides: the timeline scrolls smoothly and Reduce Motion is off.
fn glides(app: &App) -> bool {
    session_view::TimelineHost::smooth_scroll(app) && !*app.appearance_state.reduced_motion
}

/// Brings `row` near the viewport before [`place`] lands it `at` points below the viewport's
/// top. A row in view stays where it is ([`Cut::None`]). One out of view is cut to `LEAD` of a
/// viewport below its place, still inside the viewport so it mounts and measures there, and the
/// glide carries it the rest of the way ([`Cut::Pending`]). Without the glide the row is revealed
/// at once, as before.
pub(crate) fn reveal(app: &App, row: &RowTarget, at: f32, tx: &mut Tx) -> Cut {
    if !glides(app) {
        tx.instant();
        tx.scroll_into_view_in(format!("scroll-{}", row.session), row.row_key.clone());
        return Cut::None;
    }
    let marks = app.timeline_fx.ends.recall.marks(&row.session);
    if marks.with_visible(|keys| keys.contains(&row.row_key)) {
        return Cut::None;
    }
    let vh = marks.viewport_height().unwrap_or(2.0 * at);
    let from = at + (vh * LEAD).min(vh - at - CUT_ROOM).max(0.0);
    tx.scroll_key_to(row.row_key.clone(), from);
    Cut::Pending(from)
}

/// What a cut row keeps of the viewport under its top, so enough of it shows to mount.
const CUT_ROOM: f32 = 48.0;

/// Lands `row`'s top `at` points below the timeline viewport's top. With the glide it eases there
/// on the timeline's scroll spring (`tok::motion::GLIDE`, critically damped: no overshoot) from
/// where the row drew last frame, or from where [`reveal`]'s drawn cut left it; otherwise, and
/// when neither is known, it jumps there.
pub(crate) fn place(app: &App, row: &RowTarget, at: f32, cut: Cut, tx: &mut Tx) {
    if !glides(app) {
        tx.scroll_key_to(row.row_key.clone(), at);
        return;
    }
    let from = match cut {
        Cut::Drawn(from) => Some(from),
        Cut::None | Cut::Pending(_) => None,
    };
    let (session, key) = (row.session.clone(), row.row_key.clone());
    let scroll = format!("scroll-{session}");
    tx.read_scroll_offset(scroll.clone(), move |app: &mut App, pos, tx| {
        let marks = app.timeline_fx.ends.recall.marks(&session);
        let drawn = marks
            .with_visible(|keys| keys.contains(&key))
            .then(|| marks.row_drawn_rect(&key).zip(marks.view_drawn_rect()).map(|(r, v)| r[1] - v[1]))
            .flatten();
        match pos.zip(drawn.or(from)) {
            Some((pos, top)) => {
                tx.animated();
                tx.scroll_to(scroll, 0.0, (pos.offset[1] + top - at).max(0.0));
            }
            None => tx.scroll_key_to(key, at),
        }
    });
}

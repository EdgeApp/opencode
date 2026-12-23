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

use super::timeline::{SeekQuery, TimelineNavEvent, current_server_session, find_row_for_message, seek_in_active_session, step_nav_tx};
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

//! Heap accounting for `NavState` (`NavState::estimated_bytes`, perf monitor only).

use std::collections::HashSet;
use std::rc::Rc;

use opencode_kit::model::SharedStr;
use opencode_kit::servers::ServerKey;

use super::{model, source};

pub(super) fn collapsed_rc_bytes(set: &Rc<HashSet<String>>, seen_bytes: &mut HashSet<usize>) -> usize {
    if !seen_bytes.insert(Rc::as_ptr(set).addr()) {
        return 0;
    }
    let mut total = size_of::<HashSet<String>>().saturating_add(set.capacity().saturating_mul(size_of::<String>() + 1));
    for k in set.iter() {
        total = total.saturating_add(k.capacity());
    }
    total
}

pub(super) fn nav_draft_bytes(d: &model::NavDraft) -> usize {
    d.key
        .len()
        .saturating_add(d.uid.len())
        .saturating_add(d.id.len())
        .saturating_add(d.project_id.as_deref().map_or(0, str::len))
        .saturating_add(d.preview.len())
}

fn section_keys_rc_bytes(keys: &Rc<[(ServerKey, SharedStr)]>, seen_bytes: &mut HashSet<usize>) -> usize {
    if !seen_bytes.insert(Rc::as_ptr(keys).cast::<()>().addr()) {
        return 0;
    }
    let mut total = keys.len().saturating_mul(size_of::<(ServerKey, SharedStr)>());
    for (_, sid) in keys.iter() {
        total = total.saturating_add(sid.heap_bytes(seen_bytes));
    }
    total
}

pub(super) fn section_rc_bytes(sec: &Rc<model::Section>, seen_bytes: &mut HashSet<usize>) -> usize {
    if !seen_bytes.insert(Rc::as_ptr(sec).addr()) {
        return 0;
    }
    let mut total = size_of::<model::Section>()
        .saturating_add(sec.id.capacity())
        .saturating_add(sec.vhdr_key.capacity())
        .saturating_add(sec.rows.capacity().saturating_mul(size_of::<model::Row>()))
        .saturating_add(section_keys_rc_bytes(&sec.hidden_sessions, seen_bytes))
        .saturating_add(section_keys_rc_bytes(&sec.unread, seen_bytes))
        .saturating_add(section_keys_rc_bytes(&sec.read, seen_bytes));
    if let Some(h) = &sec.heading {
        total = total.saturating_add(match h {
            model::SectionHeading::Project { project_id, name, shelf, .. } => project_id
                .as_ref()
                .map_or(0, String::capacity)
                .saturating_add(name.capacity())
                .saturating_add(shelf.as_ref().map_or(0, |l| source::rc_str_bytes(&l.first_uid, seen_bytes))),
            model::SectionHeading::Server { name } => name.capacity(),
            model::SectionHeading::User { id, name } => id.capacity().saturating_add(name.capacity()),
            model::SectionHeading::Status(_)
            | model::SectionHeading::Date(_)
            | model::SectionHeading::Running
            | model::SectionHeading::Hidden => 0,
        });
    }
    for row in &sec.rows {
        match row {
            model::Row::Draft(d) => {
                total = total
                    .saturating_add(d.uid.capacity())
                    .saturating_add(d.vkey.capacity())
                    .saturating_add(nav_draft_bytes(&d.draft));
            }
            model::Row::Session(sr) => {
                total = total
                    .saturating_add(source::nav_session_rc_bytes(&sr.session, seen_bytes))
                    .saturating_add(sr.more.capacity().saturating_mul(size_of::<model::SubagentMore>()));
                for m in &sr.more {
                    total = total.saturating_add(m.parent_key.capacity()).saturating_add(m.parent_uid.capacity());
                }
            }
        }
    }
    total
}

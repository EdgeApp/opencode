//! When a sidebar row's request popover is up, as an explicit state machine (modelled on the
//! session hover card's, `features/tab-preview/src/preview.rs`). Time is the frame clock the
//! caller passes in (`tx.clock()`), never a wall clock, so the wasm32 build reads no `std` time.

/// The hover that must rest on a waiting row before its popover opens (the session hover
/// card's `OPEN_DELAY`).
pub(super) const OPEN_DELAY: f64 = 0.75;
/// How long the pointer has to cross from the row into the popover before a hover-opened one
/// closes.
pub(super) const LEAVE_GRACE: f64 = 0.25;
/// After a popover closes, the next waiting row's opens without the delay within this.
pub(super) const SKIP_WINDOW: f64 = 0.5;

/// What opened the popover. A hover-opened one closes when the pointer leaves both the row and
/// the popover; a pressed or keyed one stays until it's dismissed or its request settles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Via {
    Hover,
    Press,
    Key,
}

/// `U` names a row: its anchor key and the session it shows.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum State<U> {
    /// Nothing is up. A hover-opened popover that closed lets the next row's open at once until
    /// `warm_until`. One that was dismissed leaves the pointer `resting` on its row: that row's
    /// hover asks again only once the pointer has left it.
    Closed { warm_until: f64, resting: Option<U> },
    /// The pointer rests on waiting row `uid` since `since`.
    Waiting { uid: U, since: f64 },
    Open { uid: U, via: Via },
    /// A hover-opened popover the pointer left at `since`: it closes after the grace unless the
    /// pointer reaches the row or the popover first.
    Leaving { uid: U, since: f64 },
}

impl<U> Default for State<U> {
    fn default() -> Self {
        State::Closed { warm_until: f64::NEG_INFINITY, resting: None }
    }
}

impl<U: PartialEq> State<U> {
    /// The row whose popover is on screen.
    pub(crate) fn shown(&self) -> Option<&U> {
        match self {
            State::Open { uid, .. } | State::Leaving { uid, .. } => Some(uid),
            State::Closed { .. } | State::Waiting { .. } => None,
        }
    }

    pub(crate) fn via(&self) -> Option<Via> {
        match self {
            State::Open { via, .. } => Some(*via),
            State::Leaving { .. } => Some(Via::Hover),
            State::Closed { .. } | State::Waiting { .. } => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Event<'a, U> {
    /// The pointer entered or left row `uid`; `waiting` is whether it holds a request.
    RowHover { uid: &'a U, inside: bool, waiting: bool },
    PopoverHover { inside: bool },
    /// The row's status target or request action was pressed: it toggles the popover.
    DotPress { uid: &'a U },
    /// Right Arrow on a focused waiting row.
    KeyOpen { uid: &'a U },
    /// A press or a typed answer inside the popover: a hover-opened one now stays like a
    /// pressed one, so the pointer drifting out doesn't take a half-typed answer away.
    Engage,
    Escape,
    OutsidePress,
    /// Row `uid` holds no request any more.
    Settled { uid: &'a U },
    Tick,
}

/// Where the keyboard goes after a step.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Focus {
    #[default]
    Stay,
    /// The popover's first control.
    Popover,
    /// The row the popover belonged to.
    Row,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Effects {
    /// The popover opened, or moved to another row.
    pub shown: bool,
    /// The popover closed: its exit plays.
    pub closed: bool,
    pub focus: Focus,
    /// When to send [`Event::Tick`] next.
    pub wake: Option<f64>,
}

impl Effects {
    fn shown(focus: Focus) -> Self {
        Effects { shown: true, focus, ..Effects::default() }
    }
    fn closed(focus: Focus) -> Self {
        Effects { closed: true, focus, ..Effects::default() }
    }
    fn wake(at: f64) -> Self {
        Effects { wake: Some(at), ..Effects::default() }
    }
}

/// The machine and the row the pointer is on, as rows last said. While a pressed or keyed
/// popover's scrim covers the rows they report the pointer leaving; that isn't the pointer
/// moving, so the row is kept.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Machine<U> {
    pub state: State<U>,
    pointer: Option<U>,
}

impl<U> Default for Machine<U> {
    fn default() -> Self {
        Machine { state: State::default(), pointer: None }
    }
}

pub(crate) fn step<U: Clone + PartialEq>(m: &mut Machine<U>, event: Event<'_, U>, now: f64) -> Effects {
    if let Event::RowHover { uid, inside, .. } = event {
        let scrim = matches!(m.state, State::Open { via: Via::Press | Via::Key, .. });
        if inside {
            m.pointer = Some(uid.clone());
        } else if !scrim && m.pointer.as_ref() == Some(uid) {
            m.pointer = None;
        }
    }
    let pointer = m.pointer.clone();
    step_state(&mut m.state, pointer, event, now)
}

fn step_state<U: Clone + PartialEq>(state: &mut State<U>, pointer: Option<U>, event: Event<'_, U>, now: f64) -> Effects {
    // A dismissal: the row under the pointer doesn't reopen it until the pointer leaves.
    let close = |state: &mut State<U>, focus: Focus| {
        *state = State::Closed { warm_until: f64::NEG_INFINITY, resting: pointer.clone() };
        Effects::closed(focus)
    };
    match event {
        Event::RowHover { uid, inside, .. } if matches!(state, State::Closed { resting: Some(r), .. } if r == uid) => {
            if !inside {
                *state = State::default();
            }
            Effects::default()
        }
        Event::RowHover { uid, inside: true, waiting: true } => match state {
            State::Open { uid: u, .. } if u == uid => Effects::default(),
            // Back on the row before the grace ran out.
            State::Leaving { uid: u, .. } if u == uid => {
                *state = State::Open { uid: uid.clone(), via: Via::Hover };
                Effects::default()
            }
            // Another waiting row while one is up, or just after it closed: it switches at once.
            State::Open { via: Via::Hover, .. } | State::Leaving { .. } => {
                *state = State::Open { uid: uid.clone(), via: Via::Hover };
                Effects::shown(Focus::Stay)
            }
            State::Closed { warm_until, .. } if now < *warm_until => {
                *state = State::Open { uid: uid.clone(), via: Via::Hover };
                Effects::shown(Focus::Stay)
            }
            State::Closed { .. } | State::Waiting { .. } => {
                *state = State::Waiting { uid: uid.clone(), since: now };
                Effects::wake(now + OPEN_DELAY)
            }
            // A pressed or keyed popover stays where it is.
            State::Open { .. } => Effects::default(),
        },
        Event::RowHover { uid, inside, .. } => match state {
            State::Waiting { uid: u, .. } if u == uid || inside => {
                *state = State::default();
                Effects::default()
            }
            State::Open { uid: u, via: Via::Hover } if u == uid && !inside => {
                *state = State::Leaving { uid: uid.clone(), since: now };
                Effects::wake(now + LEAVE_GRACE)
            }
            _ => Effects::default(),
        },
        Event::PopoverHover { inside } => match state {
            State::Leaving { uid, .. } if inside => {
                *state = State::Open { uid: uid.clone(), via: Via::Hover };
                Effects::default()
            }
            State::Open { uid, via: Via::Hover } if !inside => {
                *state = State::Leaving { uid: uid.clone(), since: now };
                Effects::wake(now + LEAVE_GRACE)
            }
            _ => Effects::default(),
        },
        Event::DotPress { uid } => match state {
            // A hover-opened popover is already up under the pointer: the press keeps it.
            State::Open { uid: u, via: Via::Hover } | State::Leaving { uid: u, .. } if u == uid => {
                *state = State::Open { uid: uid.clone(), via: Via::Press };
                Effects::default()
            }
            State::Open { uid: u, .. } if u == uid => close(state, Focus::Stay),
            _ => {
                *state = State::Open { uid: uid.clone(), via: Via::Press };
                Effects::shown(Focus::Stay)
            }
        },
        Event::KeyOpen { uid } => {
            let moved = state.shown() != Some(uid);
            *state = State::Open { uid: uid.clone(), via: Via::Key };
            Effects { shown: moved, focus: Focus::Popover, ..Effects::default() }
        }
        Event::Engage => match state {
            State::Open { uid, via: Via::Hover } | State::Leaving { uid, .. } => {
                *state = State::Open { uid: uid.clone(), via: Via::Press };
                Effects::default()
            }
            _ => Effects::default(),
        },
        Event::Escape => match state {
            State::Open { .. } | State::Leaving { .. } => close(state, Focus::Row),
            State::Waiting { .. } => {
                *state = State::default();
                Effects::default()
            }
            State::Closed { .. } => Effects::default(),
        },
        Event::OutsidePress => match state {
            State::Open { .. } | State::Leaving { .. } => close(state, Focus::Stay),
            _ => Effects::default(),
        },
        Event::Settled { uid } => match state {
            State::Open { uid: u, via } if u == uid => {
                let focus = if *via == Via::Key { Focus::Row } else { Focus::Stay };
                close(state, focus)
            }
            State::Leaving { uid: u, .. } if u == uid => close(state, Focus::Stay),
            State::Waiting { uid: u, .. } if u == uid => {
                *state = State::default();
                Effects::default()
            }
            _ => Effects::default(),
        },
        Event::Tick => match state {
            State::Waiting { uid, since } if now >= *since + OPEN_DELAY => {
                *state = State::Open { uid: uid.clone(), via: Via::Hover };
                Effects::shown(Focus::Stay)
            }
            State::Waiting { since, .. } => Effects::wake(*since + OPEN_DELAY),
            State::Leaving { since, .. } if now >= *since + LEAVE_GRACE => {
                *state = State::Closed { warm_until: now + SKIP_WINDOW, resting: None };
                Effects::closed(Focus::Stay)
            }
            State::Leaving { since, .. } => Effects::wake(*since + LEAVE_GRACE),
            _ => Effects::default(),
        },
    }
}

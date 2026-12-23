//! What stands in the composer's place while the open session waits on someone: a question's
//! form (`question`), else a permission (`permission`). The composer's surface morphs into it
//! (`ComposerHost::composer_face`) and back once it's answered, here or anywhere else. Desktop
//! and embedder apps both draw it from here; the host says what's pending and sends the replies.

use std::ops::ControlFlow;

use std::borrow::Cow;
use std::cell::Cell;

use opencode_kit::model::Pending;
use rune::{Color, El, KeyEvent, Shadow, SpringPair, TextEdit, TextStyle, Transition, Tx, el, row, text};

use crate::composer::ComposerHost;
use crate::focus::FocusExt;
use crate::palette::{Elevate as _, Pal};

pub mod knobs;
mod ops;
pub mod permission;
pub mod question;
pub mod secret;

pub use question::Dock;

/// Which dock a call is for: the chat's, standing in the composer's place, or the one a sidebar
/// row's request popover draws (`Peek`), which shows another session's request with its own
/// picks. A host that draws both answers [`DockHost`]'s calls for the dock [`scope`] names: the
/// popover renders its face inside [`with_scope`], and every handler the dock builds runs in
/// the scope it was built in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum DockScope {
    #[default]
    Chat,
    Peek,
}

thread_local! {
    static SCOPE: Cell<DockScope> = const { Cell::new(DockScope::Chat) };
}

/// The dock the current render or handler is for.
#[inline]
pub fn scope() -> DockScope {
    SCOPE.get()
}

/// Runs `f` for the dock `scope` names, then restores the one before.
pub fn with_scope<R>(scope: DockScope, f: impl FnOnce() -> R) -> R {
    struct Restore(DockScope);
    impl Drop for Restore {
        fn drop(&mut self) {
            SCOPE.set(self.0);
        }
    }
    let _restore = Restore(SCOPE.replace(scope));
    f()
}

/// The prefix the popover's dock puts on the element keys the window looks up by name (focus,
/// layout reads, scroll state), so they never collide with the chat's dock on screen beside it.
pub const PEEK_KEY_PREFIX: &str = "pk-";

/// `base` as an element key in the current [`scope`].
#[inline]
pub fn scoped_key(base: &str) -> Cow<'_, str> {
    match scope() {
        DockScope::Chat => Cow::Borrowed(base),
        DockScope::Peek => Cow::Owned([PEEK_KEY_PREFIX, base].concat()),
    }
}

/// `key` with the current [`scope`]'s prefix taken off, for matching a focused key by name.
#[inline]
pub fn unscoped_key(key: &str) -> &str {
    match scope() {
        DockScope::Chat => key,
        DockScope::Peek => key.strip_prefix(PEEK_KEY_PREFIX).unwrap_or(key),
    }
}

/// A handler that runs in the scope it was built in.
pub(crate) fn in_scope<S: 'static>(f: impl Fn(&mut S, &mut Tx) + 'static) -> impl Fn(&mut S, &mut Tx) + 'static {
    let at = scope();
    move |s: &mut S, tx: &mut Tx| with_scope(at, || f(s, tx))
}

/// [`in_scope`] for a hover or focus change.
pub(crate) fn in_scope_flag<S: 'static>(f: impl Fn(&mut S, bool, &mut Tx) + 'static) -> impl Fn(&mut S, bool, &mut Tx) + 'static {
    let at = scope();
    move |s: &mut S, on: bool, tx: &mut Tx| with_scope(at, || f(s, on, tx))
}

/// [`in_scope`] for a key handler.
pub(crate) fn in_scope_key<S: 'static>(
    f: impl Fn(&mut S, &KeyEvent, &mut Tx) -> bool + 'static,
) -> impl Fn(&mut S, &KeyEvent, &mut Tx) -> bool + 'static {
    let at = scope();
    move |s: &mut S, ev: &KeyEvent, tx: &mut Tx| with_scope(at, || f(s, ev, tx))
}

/// [`in_scope`] for a field's edit binding.
pub(crate) fn in_scope_edit<S: 'static, F>(f: F) -> impl for<'a> Fn(&'a mut S) -> Option<&'a mut TextEdit> + 'static
where
    F: for<'a> Fn(&'a mut S) -> Option<&'a mut TextEdit> + 'static,
{
    let at = scope();
    move |s: &mut S| {
        let prev = SCOPE.replace(at);
        let out = f(s);
        SCOPE.set(prev);
        out
    }
}

/// What a dock face draws around itself. The chat's dock draws all of it; a popover that is
/// itself the card draws the face bare, with no fold (which means something only above the
/// composer) and no Jump (its footer has one).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DockChrome {
    /// The face's own card: its corners, fill and raised elevation.
    pub framed: bool,
    /// The question's fold control and folding from its header.
    pub fold: bool,
    /// Jump to question / request in the face.
    pub jump: bool,
}

impl DockChrome {
    pub const FULL: DockChrome = DockChrome { framed: true, fold: true, jump: true };
}

// `button.css:21` sets `font-variant-numeric: tabular-nums` on `button-v2` labels.
pub(crate) const BUTTON: TextStyle = TextStyle::new(13.0, 530.0).lh(20.0).tracking(-0.04).features("\"tnum\"");

/// O(1) pending-queue fingerprint returned by [`DockHost::dock_pending_stamp`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DockPendingStamp {
    /// Host does not maintain a versioned stamp; reconcile directly against [`DockHost::dock_pending`].
    #[default]
    Uncached,
    /// Pending queue is guaranteed empty (`dock_pending` would return an empty vector).
    Empty,
    /// Pending queue may contain items, fingerprinted by `u64` (any `u64` value, `0` included, is valid).
    NonEmpty(u64),
}

/// A host that shows the dock: its open requests and where their replies go.
pub trait DockHost: ComposerHost {
    fn dock(&self) -> &Dock;
    fn dock_mut(&mut self) -> &mut Dock;
    /// The open requests in session `id`'s family (a subagent's show on its root).
    fn dock_pending(&self, id: &str) -> Vec<Pending>;
    /// Visits open requests in session `id`'s family in the same order as [`Self::dock_pending`]
    /// without cloning non-matching entries, recording the same tracked-state dependencies.
    /// Stop early by returning [`ControlFlow::Break`].
    fn visit_dock_pending(&self, id: &str, f: &mut dyn FnMut(&Pending) -> ControlFlow<()>) {
        for p in &self.dock_pending(id) {
            if f(p).is_break() {
                break;
            }
        }
    }
    /// O(1) stamp covering pending requests for `id` and session lineage affecting them.
    /// Returning [`DockPendingStamp::Empty`] fast-paths empty frames before querying auto-accept or
    /// `dock_pending(id)`, while [`DockPendingStamp::NonEmpty`] skips `dock_pending(id)` on settled
    /// frames when `(active_session, stamp, auto_accept)` is unchanged. Defaults to
    /// [`DockPendingStamp::Uncached`] so external embedders always reconcile directly.
    fn dock_pending_stamp(&self, _id: &str) -> DockPendingStamp {
        DockPendingStamp::Uncached
    }
    /// Session `id`'s parent, when it's a subagent.
    fn dock_parent(&self, id: &str) -> Option<String>;
    /// Display label for session `id` (title, else agent name), shown on the permission dock when
    /// a subagent raised the request.
    fn dock_session_label(&self, _id: &str) -> Option<String> {
        None
    }
    /// Whether permissions for `session` are answered without asking.
    fn dock_auto_accept(&self, _session: &str) -> bool {
        false
    }
    /// Anchor the host's approval menu to the split button for this request.
    fn dock_permission_menu(&self, id: &str, trigger: El) -> El;
    fn dock_automation_schedule(&self, trigger: &opencode_kit::model::AutomationTrigger) -> String;
    /// Answers permission `id` with `decision` (`once`, `always`, `reject`).
    fn dock_reply_permission(&mut self, id: &str, decision: &str);
    /// Sends form `id`'s answer (`Dock::answer`).
    fn dock_submit_form(&mut self, id: &str);
    fn dock_dismiss_form(&mut self, id: &str);
    /// Scrolls the chat to the message holding request `form_or_request_id` (its `metadata.tool` or
    /// permission `source`); the dock offers Jump only for a request that carries that link.
    fn dock_jump(&mut self, _tx: &mut Tx, _form_or_request_id: &str) {}
    /// Saves a write-only environment secret and replies to its waiting `env-secret` form.
    fn dock_save_secret(&mut self, _req: secret::SaveRequest, _tx: &mut Tx) {}
    /// Whether request `id` still waits.
    fn dock_waiting(&self, id: &str) -> bool;
    /// Whether request `id`'s reply is on its way or taken (Desktop's `isPermissionResponding`,
    /// `isQuestionBusy`): the dock shows it with its buttons off and takes no answers.
    fn dock_busy(&self, _id: &str) -> bool {
        false
    }
    /// Whether the composer takes the keyboard back when the dock closes.
    fn dock_refocus(&self) -> bool {
        true
    }
    /// The answer field gets first refusal on recording shortcuts, before Escape blurs it.
    fn dock_dictation_key(&mut self, _ev: &KeyEvent, _tx: &mut Tx) -> bool {
        false
    }
    /// A key the typed answer's field doesn't take, for the app's shortcuts.
    fn dock_shortcut(&mut self, _ev: &KeyEvent, _tx: &mut Tx) -> bool {
        false
    }
    /// Active server key for the viewed session, when the host can switch between servers.
    fn dock_server(&self) -> Option<&str> {
        None
    }
    /// The height of the pane the dock sits in, which a long question keeps to part of.
    fn dock_pane_h(&self) -> Option<f32> {
        ["story-session", "panel"].into_iter().find_map(|k| rune::memo::layout_with(k, |r| r[3]))
    }
    /// The session whose requests the dock shows (the open one by default).
    fn dock_session(&self) -> Option<&str> {
        <Self as crate::TimelineHost>::active_session_id(self)
    }
    /// How wide the dock's face lays out, for the question's text and its header's actions.
    fn dock_width(&self) -> f32 {
        crate::style::dock_w()
    }
    /// The tallest the question's face gets, its answers scrolling inside.
    fn dock_max_h(&self) -> Option<f32> {
        question::default_max_h(self)
    }
    /// What the face draws around itself.
    fn dock_chrome(&self) -> DockChrome {
        DockChrome::FULL
    }
    /// How a face, its options and its cards arrive and leave.
    fn dock_face_transition(&self) -> Transition {
        face_transition(<Self as crate::TimelineHost>::knobs(self))
    }
}

/// Which dock face variant owns a [`RenderedDock`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DockKind {
    Question,
    Secret,
    Permission,
}

/// Request currently rendered by the window's dock.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RenderedDock {
    pub kind: DockKind,
    pub bound: std::rc::Rc<BoundRequest>,
}

/// Identity of the rendered dock request, captured by handlers so a stale callback from another
/// session, server, or request cannot act on the currently active request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BoundRequest {
    pub server: Option<String>,
    pub active_session: Option<String>,
    pub id: String,
    pub session: String,
}

impl BoundRequest {
    #[inline]
    pub(crate) fn capture<S: DockHost>(s: &S, id: &str, session: &str) -> std::rc::Rc<Self> {
        ops::bound_capture(s, id, session)
    }

    #[inline]
    pub(crate) fn matches_context<S: DockHost>(&self, s: &S) -> bool {
        ops::bound_matches_context(self, s)
    }
}

/// The composer's face while a request waits: the question's form, else the permission.
pub fn face<S: DockHost>(s: &S, p: &Pal) -> Option<Vec<El>> {
    let shown = question::face(s, p).or_else(|| secret::face(s, p)).or_else(|| permission::face(s, p));
    if shown.is_none() {
        s.dock().clear_rendered();
    }
    shown
}

/// Whether the face draws its own surfaces instead of the composer's card: the composer-integrated
/// question dock (`opencode#66825`) and the permission dock draw their own cards.
#[inline]
pub fn bare<S: DockHost>(s: &S) -> bool {
    ops::bare(s)
}

pub use opencode_ui::palette::flat;

/// What stands in the composer's place, by id: the question's form, else a permission.
#[inline]
pub fn shown<S: DockHost>(s: &S) -> Option<String> {
    ops::shown(s)
}

/// A dock (a question or a permission) opened or closed: the surface springs to its new face,
/// the timeline pinned above it rides its top edge, and the composer gets the keyboard back.
#[inline]
pub fn morph<S: DockHost>(s: &mut S, tx: &mut Tx) {
    ops::morph(s, tx);
}

/// How the composer's face and the dock's swap inside the one surface: the face that leaves
/// fades out quickly, the one that arrives rises and fades up with the morph. The morph is
/// shared by opening and closing, so the dock leaves the way it came.
pub fn face_transition(k: &rune_knobs::Knobs) -> Transition {
    Transition::asymmetric(Transition::offset(0.0, knobs::value(k, &knobs::FACE_RISE)).combined(Transition::opacity()), Transition::opacity())
        .springs(SpringPair { enter: knobs::spring(k, &knobs::FACE_IN), exit: knobs::spring(k, &knobs::FADE_OUT) })
}

/// The dock's visible icon button (`q-dismiss`, `q-minimize` folded, `q-jump`, `perm-jump`):
/// 28 pt, radius 6, its label as a tooltip above it.
pub(super) fn header_icon_btn(p: &Pal, key: &str, label: &'static str, glyph: El, live: bool) -> El {
    let b = el().key(scoped_key(key).into_owned()).role("button").label(label).size(28.0, 28.0).radius(6.0).center().child(glyph);
    if live { b.focus_default(p).help(label).help_above().hover(p.hover).press(p.pressed) } else { b.opacity(0.5).disabled(true).focusable(false) }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Variant {
    Ghost,
    Neutral,
    Submit,
    /// `contrast`: a contrast-filled Submit, on `bg-contrast` rather than Submit's
    /// `bg-icon-button-contrast` (the two differ in dark).
    Contrast,
}

/// `button-v2` at normal dock scale (`28 pt` height, matching the composer toolbar).
pub fn button(p: &Pal, key: &str, label: &str, variant: Variant, hint: Option<&str>, live: bool) -> El {
    let (fill, fg) = match variant {
        Variant::Ghost => (Color::TRANSPARENT, p.text),
        // Dark's neutral fill is translucent (`alpha-light-6`), and the theme flattens it over
        // `bg-base`; the docks it sits on are `layer-01`, so it's laid over that instead.
        Variant::Neutral if p.dark && p.theme == 0 => (flat(Color::WHITE.alpha(0.06), p.layer1), p.text),
        Variant::Neutral => (p.q.neutral, p.text),
        Variant::Submit => (p.q.submit, p.q.submit_text),
        Variant::Contrast => (p.contrast, p.q.contrast_text),
    };
    let mut b = row()
        .key(key)
        .role("button")
        .label(label.to_owned())
        .h(28.0)
        .px(12.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .fill(fill)
        .child(text(label.to_owned()).font(BUTTON).color(fg))
        .children(hint.map(|h| text(h.to_owned()).key("hint").font(BUTTON).color(fg).opacity(0.6)));
    // Disabled, as `button-v2` dims it: 0.4 for Submit and Contrast (`submit.css`), else 0.5.
    let dim = if matches!(variant, Variant::Submit | Variant::Contrast) { 0.4 } else { 0.5 };
    // Submit and Contrast lay the contrast overlays over their dark fill (`submit.css`: dark's
    // Submit `--submit-hover` is `alpha-dark-8`; button.css's `contrast`); the rest the simple ones.
    let (hover, pressed) = match variant {
        Variant::Submit if p.dark => (Color::BLACK.alpha(0x14 as f32 / 255.0), p.v2.contrast_pressed),
        Variant::Submit | Variant::Contrast => (p.v2.contrast_hover, p.v2.contrast_pressed),
        Variant::Ghost | Variant::Neutral => (p.hover, p.pressed),
    };
    b = if live { b.focus_default(p).hover(hover).press(pressed) } else { b.opacity(dim).disabled(true).focusable(false).hit().cursor(rune::Cursor::NotAllowed) };
    match variant {
        Variant::Ghost => {}
        Variant::Neutral => b = b.elevate(opencode_ui::toast::neutral_lift(p)),
        // `--v2-elevation-button-contrast` under the top-lit highlight (`--submit-highlight`,
        // brighter on dark's light Submit fill).
        Variant::Submit | Variant::Contrast => {
            let lit = if variant == Variant::Submit && p.dark { 0.6 } else { 0.2 };
            let (y, blur, drop) = if p.dark { (1.0, 2.0, 0.4) } else { (1.0, 1.5, 0.2) };
            b = b.gradient(Color::WHITE.alpha(lit), Color::WHITE.alpha(0.0)).shadow(y, blur, Color::BLACK.alpha(drop)).box_shadow(Pal::ring_out(p.q.submit_ring));
            // The rest of the elevation (`theme.css`): light's inner lit top and shaded bottom
            // (`alpha-light-14`, `alpha-dark-6`), dark's lit top edge 0.5 pt up (`alpha-light-30`).
            let inset = |y: f32, color: Color| Shadow { y, blur: 2.0, color, inset: true, ..Shadow::default() };
            b = if p.dark {
                b.box_shadow(Shadow { y: -0.5, color: Color::WHITE.alpha(0x4d as f32 / 255.0), ..Shadow::default() })
            } else {
                b.box_shadow(inset(1.0, Color::WHITE.alpha(0x24 as f32 / 255.0))).box_shadow(inset(-1.0, Color::BLACK.alpha(0x0f as f32 / 255.0)))
            };
        }
    }
    b
}

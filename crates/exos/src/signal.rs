//! Typed signal handles.
//!
//! A signal is a piece of state in the browser. It is declared once, in Rust,
//! and the handle is the only way to read or write it, so there is no name to
//! keep in step with anything.
//!
//! ```ignore
//! let gone = signal(false);   // Signal<bool>
//!
//! view! {
//!     <li id={ row_id } {&gone} {show(!gone.get())}>
//!         <button {on_click(|_| gone.set(true))}>"Delete"</button>
//!     </li>
//! }
//! ```
//!
//! Signals hold state the server does **not** own: a row pending deletion, a
//! modal, a draft input, a selection. Server-owned state lives in markup and
//! changes only by a patch. Mirroring it into a signal gives one value two
//! sources of truth, and they drift as soon as a patch lands.
//!
//! # Which signals have a name
//!
//! None of them, as far as anything that writes a template is concerned. Every
//! signal is keyed by a name in the client store, because the store is a map,
//! but no name here is written by hand:
//!
//! - A signal from [`signal`] is named after where it was declared.
//! - A `#[model]` field is named after its model and itself, so that every
//!   `signals()` call agrees and the template that declares one and the
//!   handler that writes it with [`Effect::set`](crate::Effect::set) name the
//!   same signal. The *field* name is still the JSON key of the request body,
//!   which is a contract; the signal name is not, and they are two different
//!   strings in the generated call.
//!
//! # Where a signal lives
//!
//! The two kinds are declared into two different places, and that follows
//! from what their names are for.
//!
//! A signal from [`signal`] belongs to the element that declares it. A hundred
//! rows share one name and hold a hundred values, which is the whole point,
//! and nothing off the page can reach one.
//!
//! A `#[model]` field belongs to the document, wherever the element that
//! declares it happens to sit. It has to: a handler answers with
//! [`Effect::set`](crate::Effect::set), and the client applies that against
//! the document root, so a field declared into an element's scope would be a
//! different signal of the same name and the write would reach nothing. Being
//! reachable from the server is what a model field is for, so it is what the
//! handle declares rather than something a template has to arrange by putting
//! the declaration on `<html>`.
//!
//! That makes a model's state the page's. One model is one value however many
//! elements declare it, and they cannot disagree, since the starting value is
//! always the model's `Default`. It outlives the element that declared it, and
//! a navigation re-seeds whatever the arriving document declares, so a page
//! starts as its own markup says rather than as the last page left things.
//!
//! The exception is a name some other language owns, such as the sortable
//! plugin's `_order`. Those are written in JavaScript, so they reach a
//! template as a raw expression and [`view!`](crate::view) declares them where
//! it finds them. Nothing in Rust can hand out a handle to one.

use core::{hash::Hasher as _, marker::PhantomData, panic::Location};

use serde::Serialize;
use serde_json::Value;

use crate::{IntoJs, Js, fnv::Fnv1a, js::emit};

/// Where a signal's name is resolved from.
///
/// Not something a template chooses. Each kind of handle declares the only
/// placement that makes sense for it; see the module docs.
///
/// Non-exhaustive because the two placements answer where a name lives, and
/// how long its value lasts is a second question this may one day have to
/// answer too.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
#[non_exhaustive]
pub enum Placement {
    /// The element that declares it, so repeating a name down a list is what
    /// gives every row its own value.
    Element,
    /// The document, so a handler can write it with
    /// [`Effect::set`](crate::Effect::set) wherever it was declared.
    Document,
}

/// A piece of client state.
///
/// The handle carries the type, the name and where the name lives. A signal
/// from [`signal`] resolves against the DOM scope it is declared on, so a
/// hundred rows can each hold their own without colliding and nothing has to
/// invent `gone_3`; a `#[model]` field resolves against the document.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Signal<T> {
    name: String,
    initial: Value,
    placement: Placement,
    marker: PhantomData<fn() -> T>,
}

impl<T> Signal<T> {
    /// A signal on the element that declares it, under a name the caller
    /// chooses.
    ///
    /// Private, because a name is a contract and the two things entitled to
    /// one build it themselves; see the module docs. `initial` is taken by
    /// value so that it also fixes `T`, sparing every call site a turbofish.
    fn new(name: impl Into<String>, initial: T) -> Self
    where
        T: Serialize,
    {
        let initial = serde_json::to_value(&initial).unwrap_or(Value::Null);
        Self::with_value(name, initial, Placement::Element)
    }

    /// A signal whose starting value is already serialized.
    ///
    /// `#[model]` uses this with [`Placement::Document`]: it has the model's
    /// `Default` as one JSON object and splits it per field, so it never needs
    /// `T: Serialize` for each field on its own. Public only because that
    /// expansion lands in another crate.
    #[doc(hidden)]
    pub fn with_value(name: impl Into<String>, initial: Value, placement: Placement) -> Self {
        Self {
            name: name.into(),
            initial,
            placement,
            marker: PhantomData,
        }
    }

    /// Where this signal's name is resolved from.
    pub const fn placement(&self) -> Placement {
        self.placement
    }

    /// The name this signal is declared under.
    ///
    /// For a signal from [`signal`] this is generated and carries no promise:
    /// it is here to be read while debugging, not to be written into a
    /// template. Reach the signal through the handle instead.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// The value it starts at.
    pub fn initial(&self) -> &Value {
        &self.initial
    }

    /// Reads the signal in the browser.
    pub fn get(&self) -> Js<T> {
        Js::raw(format!("$.{}", self.name))
    }

    /// Writes it.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn set(&self, value: impl IntoJs<T>) {
        emit(format!("$.{} = {}", self.name, value.into_js().source()));
    }
}

impl Signal<bool> {
    /// Flips the signal.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn toggle(&self) {
        emit(format!("$.{name} = !$.{name}", name = self.name));
    }
}

impl<T> Signal<Vec<T>> {
    /// Empties the collection.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn clear(&self) {
        emit(format!("$.{} = []", self.name));
    }

    /// Appends a value.
    ///
    /// A fresh array is assigned rather than mutating in place, because that
    /// is what makes the runtime notice the change.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn push(&self, value: impl IntoJs<T>) {
        emit(format!(
            "$.{name} = [...$.{name}, {}]",
            value.into_js().source(),
            name = self.name
        ));
    }

    /// Adds the value when absent and removes it when present, which is what
    /// a checkbox does.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn toggle_member(&self, value: impl IntoJs<T>) {
        let value = value.into_js().into_source();

        emit(format!(
            "$.{name} = $.{name}.includes({value}) \
             ? $.{name}.filter(held => held !== {value}) \
             : [...$.{name}, {value}]",
            name = self.name
        ));
    }
}

/// A signal nothing off the page names.
///
/// This is how client state is declared. The handle is the whole interface:
/// put it in an attribute block to declare it, call [`get`](Signal::get) and
/// [`set`](Signal::set) to use it.
///
/// ```
/// # use exos::signal;
/// let gone = signal(false);          // Signal<bool>
/// assert_eq!(gone.get().source(), format!("$.{}", gone.name()));
/// ```
///
/// Where the same state is also what an action sends, use `#[model]`, which
/// names its signals per field rather than per call site so that every
/// `signals()` call hands back the same ones.
///
/// # What this cannot hold
///
/// State a handler may have to put back. A declaration here is applied when the
/// element is inserted and never again, so a patch that re-renders the element
/// leaves the signal holding whatever it held, and
/// [`Effect::set`](crate::Effect::set) cannot reach it either, because it
/// writes only what lives on the document.
///
/// That matters for exactly one shape, and it is a common one: a row hidden
/// speculatively by a click the server can refuse. Held here it stays hidden
/// until a reload. Held on a `#[model]` field, the reply that refuses can show
/// it again.
#[track_caller]
pub fn signal<T: Serialize>(initial: T) -> Signal<T> {
    Signal::new(generated(Location::caller()), initial)
}

/// One field of a model, handle and all.
///
/// The signal it wraps is the value, and it derefs to that, so everything a
/// signal does a field does: `form.email.get()`, `bind(&form.email)`,
/// `Effect::set(&form.email, ..)`. What it adds is what validation put beside
/// the value, which is why a plain [`signal`] is not one of these: nothing
/// declares rules about a signal nothing off the page can name.
#[derive(Clone, Debug, Eq, PartialEq)]
#[must_use = "a field does nothing until it is bound to a control"]
pub struct Bound<T> {
    signal: Signal<T>,
    state: &'static str,
    rules: Option<Js<String>>,
    group: Option<&'static str>,
    arms: &'static str,
    check: &'static str,
    revise: &'static str,
}

impl<T> Bound<T> {
    /// Wraps a signal in the record its model's errors live in and in its own
    /// rules, as the browser will ask them.
    ///
    /// Called by the `#[model]` expansion, which is the only thing that knows
    /// all three.
    #[doc(hidden)]
    pub const fn new(signal: Signal<T>, state: &'static str, rules: Option<Js<String>>) -> Self {
        Self {
            signal,
            state,
            rules,
            group: None,
            arms: "",
            check: "",
            revise: "",
        }
    }

    /// The same, for a field of a row.
    ///
    /// `group` is the [`Rows`](crate::Rows) field this row belongs to. A row's
    /// message is keyed by where the row sits rather than by a name, because
    /// every row of one group carries the same field names, so the key is only
    /// complete once the browser can say which row this is.
    #[doc(hidden)]
    pub const fn row(
        signal: Signal<T>,
        state: &'static str,
        rules: Option<Js<String>>,
        group: &'static str,
    ) -> Self {
        Self {
            signal,
            state,
            rules,
            group: Some(group),
            arms: "",
            check: "",
            revise: "",
        }
    }

    /// Says which fields' rules this one arms, space separated.
    ///
    /// A gate is a rule under a condition, so editing the field the condition
    /// reads changes which rules there are. The control carries the list and
    /// the runtime retires what was said about them, which is how unticking a
    /// box takes the complaints about the section it revealed with it.
    #[doc(hidden)]
    pub const fn arming(mut self, arms: &'static str) -> Self {
        self.arms = arms;
        self
    }

    /// Those fields, as the binding carries them.
    pub const fn arms(&self) -> &'static str {
        self.arms
    }

    /// Says which model answers this field's round trip, where it has one.
    ///
    /// The model's own name rather than the record's: a field of a row writes
    /// its message into the form's record and is checked by the row model that
    /// declared the rule, and those are two different models.
    #[doc(hidden)]
    pub const fn checking(mut self, check: &'static str) -> Self {
        self.check = check;
        self
    }

    /// That model, as the binding carries it.
    ///
    /// Empty where nothing about this field needs the server, which is what
    /// tells the control there is no round trip to make.
    pub const fn check(&self) -> &'static str {
        self.check
    }

    /// Says which form a change to this field revises, where it revises one.
    #[doc(hidden)]
    pub const fn revising(mut self, form: &'static str) -> Self {
        self.revise = form;
        self
    }

    /// That form, as the binding carries it, or empty.
    pub const fn revise(&self) -> &'static str {
        self.revise
    }

    /// Writes it, and where the field revises a form, asks for that form
    /// again, as a control bound to it does on a change. A value picked in a
    /// dialog rather than a `select`, for example, narrows what depends on
    /// it all the same.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn set(&self, value: impl IntoJs<T>) {
        self.signal.set(value);
        self.revised();
    }

    fn revised(&self) {
        if !self.revise.is_empty() {
            emit(format!("revise({})", crate::js::quote_js(self.revise)));
        }
    }

    /// The rows field this is one row's copy of, where it is one.
    pub const fn group(&self) -> Option<&'static str> {
        self.group
    }

    /// The name of the record this field's message is written into.
    pub const fn state(&self) -> &'static str {
        self.state
    }

    /// This field's own rules, as the browser asks them.
    ///
    /// Carried to the control by [`bind`](crate::bind) rather than read here:
    /// the runtime evaluates them and writes the answer into the record, so
    /// there is one slot a message lives in whoever decided it.
    pub const fn rules(&self) -> Option<&Js<String>> {
        self.rules.as_ref()
    }

    /// What is wrong with this field, or the empty string.
    ///
    /// One index into one record, whichever side put the message there. The
    /// server writes it on a refusal; the control writes it as it is typed
    /// into, which is also what takes a stale verdict away, since a value
    /// nobody has judged since it changed cannot have a message about it.
    pub fn error(&self) -> Js<String> {
        let key = crate::js::quote_js(self.signal.name());

        // A row's key is only complete in the browser, which is the one place
        // that can say where the row sits.
        match self.group {
            Some(group) => Js::raw(format!(
                "rowError($.{state}, {group}, {key}, el)",
                state = self.state,
                group = crate::js::quote_js(group),
            )),
            None => Js::raw(format!("($.{state}[{key}] ?? \"\")", state = self.state)),
        }
    }

    /// Whether anything is.
    pub fn invalid(&self) -> Js<bool> {
        !self.error().is_empty()
    }
}

impl Bound<bool> {
    /// Flips it, and asks for its form again as [`Bound::set`] does.
    ///
    /// # Panics
    ///
    /// If called outside a handler; see [`emit`].
    pub fn toggle(&self) {
        self.signal.toggle();
        self.revised();
    }
}

impl<T> core::ops::Deref for Bound<T> {
    type Target = Signal<T>;

    fn deref(&self) -> &Self::Target {
        &self.signal
    }
}

/// Declared exactly as the signal it wraps, so a handle in an attribute block
/// still puts its fields on the document.
impl<T> crate::attributes::IntoAttributes for &Bound<T> {
    fn write(self, attributes: &mut crate::attributes::Attributes) {
        crate::attributes::IntoAttributes::write(&self.signal, attributes);
    }
}

/// A typed reference to one field of a model.
///
/// Generated by `#[model]` as an associated constant, so error reporting and
/// form handling key off something the compiler checks rather than a string
/// that quietly stops matching when the field is renamed.
#[derive(Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Field<M> {
    name: &'static str,
    marker: PhantomData<fn() -> M>,
}

/// Written out rather than derived, because a derive puts `M: Copy` on the
/// impl and a model is never `Copy`. The token is a `&'static str` whatever `M`
/// is, so the bound would only ever have been wrong.
impl<M> Copy for Field<M> {}

impl<M> Clone for Field<M> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<M> Field<M> {
    /// Names a field of `M`.
    ///
    /// Called by the `#[model]` expansion, which lands in another crate. There
    /// is no reason to name a field by hand.
    #[doc(hidden)]
    pub const fn new(name: &'static str) -> Self {
        Self {
            name,
            marker: PhantomData,
        }
    }

    /// The field's name.
    pub const fn name(&self) -> &'static str {
        self.name
    }
}

/// A name derived from where the signal was declared.
///
/// Being a function of the call site rather than a counter is what a live
/// fragment needs: its body renders inline and again from whatever publishes
/// it, and the two must agree byte for byte.
///
/// A helper called once per row hands every row the same name, which is
/// exactly right, because each row is its own scope. Two signals collide only
/// when one element declares both, and that is the clash a hand-written name
/// could always have.
///
/// Shared with [`debounce`](crate::js::debounce), which needs a key with exactly
/// these properties and resolves it against the same scopes.
pub(crate) fn generated(at: &Location<'_>) -> String {
    // The same hash a topic gets, for the same reason it is written down
    // rather than borrowed. Truncated to 32 bits: a collision has to survive
    // landing on the same element to matter at all.
    let mut hasher = Fnv1a::new();

    hasher.write(at.file().as_bytes());
    hasher.write_u32(at.line());
    hasher.write_u32(at.column());

    // Leading letter, because a JavaScript identifier cannot start with a
    // digit and this name is read back as `$.<name>`.
    format!("s{:08x}", hasher.finish() >> 32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js::record;

    #[test]
    fn a_handle_reads_and_writes_by_name() {
        let gone = Signal::new("gone", false);

        assert_eq!(gone.get().source(), "$.gone");
        assert_eq!(record(|| gone.set(true)), "$.gone = true");
        assert_eq!(record(|| gone.toggle()), "$.gone = !$.gone");
    }

    #[test]
    fn collection_helpers_assign_rather_than_mutate() {
        let picked: Signal<Vec<u32>> = Signal::new("picked", Vec::new());

        assert_eq!(record(|| picked.clear()), "$.picked = []");
        assert!(record(|| picked.push(3_u32)).starts_with("$.picked = [...$.picked,"));
    }

    #[test]
    fn toggling_a_member_is_symmetric() {
        let picked: Signal<Vec<u32>> = Signal::new("picked", Vec::new());
        let script = record(|| picked.toggle_member(7_u32));

        assert!(script.contains("includes(7)"));
        assert!(script.contains("filter(held => held !== 7)"));
    }

    #[test]
    fn a_generated_name_is_a_javascript_identifier() {
        let gone = signal(false);

        assert!(gone.name().starts_with('s'));
        assert!(gone.name().chars().all(|c| c.is_ascii_alphanumeric()));
        assert_eq!(gone.initial(), &serde_json::json!(false));
    }

    /// What a live fragment depends on: its body renders inline and again from
    /// whatever publishes it, so one call site has to keep producing one name.
    #[test]
    fn one_call_site_always_produces_the_same_name() {
        fn declare() -> Signal<bool> {
            signal(false)
        }

        assert_eq!(declare().name(), declare().name());
    }

    #[test]
    fn two_call_sites_produce_different_names() {
        let first = signal(false);
        let second = signal(false);

        assert_ne!(first.name(), second.name());
    }

    #[test]
    fn setting_a_field_that_revises_asks_for_its_form_again() {
        let club = Bound::new(Signal::new("club", String::new()), "errors", None);
        let league = club.clone().revising("game-form");

        assert_eq!(record(|| club.set("a")), r#"$.club = "a""#);
        assert_eq!(
            record(|| league.set("a")),
            r#"$.club = "a"; revise("game-form")"#
        );

        let away = Bound::new(Signal::new("away", false), "errors", None).revising("game-form");
        assert_eq!(
            record(|| away.toggle()),
            r#"$.away = !$.away; revise("game-form")"#
        );
    }

    #[test]
    fn a_field_token_carries_its_name() {
        struct Draft;
        const SKU: Field<Draft> = Field::new("sku");

        assert_eq!(SKU.name(), "sku");
    }
}

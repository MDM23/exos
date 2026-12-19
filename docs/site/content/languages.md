# Languages

Declare the ones the application is built in, once, at the crate root:

```rust
exos::locales! {
    De = "de",
    #[fallback]
    En = "en",
}
```

That generates `Locale`: the tags, the fallback, each language's writing
direction, and, per language, exactly the plural categories CLDR gives it, so
`de::Plural` has `One` and `Other` while `ar::Plural` has six. The table is
vendored as source, nothing is fetched while your crate builds, and only the
languages you declared are compiled into it.

`exos::locale()` says which one a request is in:

```rust
let locale: Locale = exos::locale();
```

In order, first hit wins:

1. A `Locale` in the request scope, put there by you.
2. `Accept-Language`, matched against your tags by RFC 4647 lookup, so `de-CH`
   finds `de`. A range is only ever shortened, so `pt` does not find a `pt-BR`
   you declared; declare `pt` too if you want to answer it.
3. The fallback, which is why this answers with a `Locale` rather than an
   `Option`. There is no such thing as a request in no language.

Outside a request it panics, as the scope does. Inside a live fragment it
answers with the language the fragment renders in, which is part of the
fragment's topic rather than read from the request: a page in German subscribes
to the German render, and a publish renders the fragment once for each language
you declared. A fragment with no words in it is rendered once and sent to all
of them. Nothing about this is declared per fragment; see [live
fragments](live-fragments#the-invariant).

Step 1 is the override, and it belongs where you already resolve who is
reading:

```rust
if let Some(viewer) = data::<Sessions>().viewer(&id).await? {
    exos::scope().set(viewer.locale);
    exos::scope().set(viewer);
}
```

That is [the handler that resolves a session](sessions#why-it-stops-there) with one
more line in it. `Locale` is `Copy`, so the language goes in before the viewer
moves.

exos writes no language cookie and has nowhere to keep one. The preference
lives in the profile that owns it, a second copy disagrees with it the moment
the reader changes their language on their phone, and whether such a cookie
needs consent is a question about your jurisdiction rather than about a
framework. An anonymous language switcher is one cookie you write and read in
step 1.

## What the document carries

```rust
view! {
    <html { exos::locale::lang(locale) }>
}
```

`lang`, and `dir` where the script runs right to left. Not decoration: the
browser hands `document.documentElement.lang` to every `Intl` call, so this is
how the two halves of a page agree on the language. Both move with a
navigation, which morphs the body and would otherwise leave a page in one
language being read as the one before it.

A response that reached step 2 carries `Vary: Accept-Language`, including one
whose request sent no header at all, because a request that had sent one would
have been answered differently and a cache has to be told. A response you
decided yourself carries no such claim, since it did not vary by the header,
and a page rendered for one reader is yours to set a caching policy for.

## Messages

Text is Rust, declared wherever it is used:

```rust
exos::messages! {
    clear_selection {
        De = "Auswahl aufheben",
        En = "Clear selection",
    }

    items_selected(count: Plural) {
        De { One } = "{count} Element ausgewählt",
        De { _ }   = "{count} Elemente ausgewählt",
        En { One } = "{count} item selected",
        En { _ }   = "{count} items selected",
    }
}
```

That generates a function per message, where the block stands:

```rust
view! {
    <button>{ clear_selection() }</button>
    <p>{ items_selected(picked.len()) }</p>
}
```

Each function reads `exos::locale()` and answers with a `String`, so a message
interpolated into a template is escaped like every other string. No part of one
is ever parsed as HTML, which means a translation cannot introduce an element by
being edited.

Arms read like a `match`: in order, first wins, `_` and `..` as wildcards, and a
locale written with no braces answers whatever the parameters are. One thing
does not read like a `match`, on purpose: a bare name is a value rather than a
binding, so `De { One }` is that category and never "call whatever this is
`One`".

A `Plural` parameter is a count. It arrives as any whole number, so `len()` and
a literal both go in without a cast, and the categories you may name are the
ones that language has: `de::Plural` has `One` and `Other` while `ar::Plural`
has six. It is also written the way that language writes a number, so German
says 1.234 where English says 1,234 and Hindi says 12,34,567. Every other
parameter is written into the sentence with `{name}`, wherever the translation
puts it and as often as it likes:

```rust
exos::messages! {
    assigned(to: Assignee, count: Plural) {
        De { .. }          = "{count} Dateien zugewiesen",
        En { Me, One }     = "{count} file assigned to you",
        En { Me, _ }       = "{count} files assigned to you",
        En { Somebody, _ } = "{count} files assigned to {to}",
    }
}
```

An arm names one pattern per parameter, in the order they were declared. Naming
a value rather than `_` branches on that parameter, which asks that its type can
list its values:

```rust
#[derive(Clone, Copy, exos::Enumerable)]
enum Assignee {
    Me,
    Somebody,
}
```

`bool` is such a type already, and a parameter no arm ever names is only
interpolated, so it can be anything that implements `Display`. The two are
independent: `{to}` in the arm above writes the assignee into the sentence, so
that message asks `Assignee` for a `Display` as well as for this.

### Slots: a sentence with a link in it

Do not build one out of two messages. The link lands somewhere else in the next
language, and a translator handed `"Please accept the "` and `" before
continuing"` has been handed two things that are not sentences and cannot be
checked. Declare a slot instead:

```rust
exos::messages! {
    accept_terms(terms: Slot) {
        De = "Bitte die {terms}Nutzungsbedingungen{/terms} annehmen.",
        En = "Please accept the {terms}terms of service{/terms}.",
    }
}
```

```rust
accept_terms(|inner| view! { <a href="/terms">{ inner }</a> })
```

A slot is a wrapper, `FnOnce(Markup) -> Markup`, so the href, the classes and
the routing stay in Rust while the words, including the ones inside the link,
stay in the sentence. `{b}` and `{i}` are the same mechanism with the wrapper
already written, `<strong>` and `<em>`, because emphasis falls on different
words in different languages and there is nothing there for you to decide:

```rust
exos::messages! {
    unread(count: Plural) {
        En { One } = "You have {b}{count} unread{/b} message",
        En { _ }   = "You have {b}{count} unread{/b} messages",
    }
}
```

A message with a slot answers with `Markup` rather than a `String`, so
interpolating it into a template writes the elements you wrapped its words in.
Its own words are still escaped, while your crate compiles: no part of a
message string is ever parsed as HTML, and the only structure a translation can
carry is a slot you declared. Every declared slot wraps something in every
language, so a translation that drops the link fails the build rather than
shipping a sentence nobody can click.

### What the compiler holds you to

Nothing is looked up while your application runs, so all of this is a build
failure instead:

| what you did | what you get |
| --- | --- |
| left a locale out of a message | non-exhaustive match on `Locale` |
| left a category out of a locale | non-exhaustive match on `de::Plural` |
| named a category that language has not | no variant `de::Plural::Few` |
| dropped a slot from one translation | the arm that dropped it, named |
| added a language to `locales!` | both of the first two, at every message |

The last line is the guarantee and the cost in one sentence: adding a language
breaks the build until every message is translated, and there is no fallback
that quietly renders English into a German page.

Write the macro as often as you like, so that messages live next to the feature
that says them. It puts nothing around the functions, so where you want a
prefix, put the block in a module of your own naming and call it whatever
reads best from the outside. Your languages are found at `crate::Locale` by
convention; write `exos::messages!(in path::to::Locale { ... })` where they are
somewhere else.

A count is the one number a message knows is a number. Anything else you
interpolate is written the way it displays, so format it yourself, with
`Locale::number` where a plain whole number is what you want:

```rust
let locale: Locale = exos::locale();

locale.number(1_234_567) // "1.234.567" in German
```

### A count the browser has

A count that lives in client state cannot be counted here, and the argument is
the whole of what says so. Handed a number, a message answers with the
sentence; handed an expression, it answers with one:

```rust
view! {
    <p>{ items_selected(3) }</p>
    <p {text(items_selected(picked.get().len()))}></p>
}
```

The second one projects. What rides out with the page is that one message in
the language the request resolved to, split where the number goes, and the
browser picks between the variants with `Intl.PluralRules` and writes the
number with `Intl.NumberFormat`. Both answer out of the same CLDR release the
server counted with, which a committed fixture holds them to, so a page and its
runtime never disagree about which sentence a count takes.

Only what the browser can change crosses. `assigned(Assignee::Me, count)`
resolves the assignee here and enumerates the count alone, so a message is
projected rather than a catalog. The table is the document's and an entry is
named by what it says, which is what makes the same sentence on a hundred rows
one entry and a patch's own entries merge on arrival.

Two messages do not project, and both say so at the call site rather than in
the browser:

- **One with a slot.** A projected sentence is text, and a slot would have the
  runtime build elements instead.
- **One with two counts.** They could be on two sides and a function has one
  return type, so both stay whole numbers.

Either one, handed an expression, is a build failure that says so: `` `Js<u32>`
is not a count ``.

## Dates and times

The server sends the instant and the browser writes it. A zone is a fact about
the reader that reaches the server only after the first render, and the first
render is the one that matters, so there is no round trip that could tell it in
time. The browser has the whole IANA database and it has ICU.

```rust
view! {
    <td>{ When::date(due) }</td>
    <td>"Posted " { When::ago(posted) }</td>
}
```

`When` is the whole `<time>` element, because there is one way to write that
element and every call site would otherwise write it by hand:

```html
<td><time datetime="2026-08-19T09:00:00Z"
          data-text="date(&quot;2026-08-19T09:00:00Z&quot;)">2026-08-19T09:00:00Z</time></td>
```

The element's own text is the instant, so a crawler and a reader without the
runtime see something true rather than something wrong, and a fragment that
arrives with it is rewritten the moment it lands.

`When::date`, `When::time` and `When::ago` are the three, all taking an
[`Instant`](https://docs.rs/exos/latest/exos/struct.Instant.html): UTC
milliseconds, written and read as RFC 3339. Keep whichever date crate the
application already has and convert at the edge. `.short()` and `.long()` ask
for another form, and `.to_js()` hands over the expression alone, for a date
that belongs in a `title` rather than in an element of its own.

Relative time is re-read every half minute while something on the page is
asking, and not at all while nothing is.

### A clock that runs

A stopwatch or a game clock counts every second, which `When` does not.
`Js::<i32>::seconds_since(at)` is the count as an expression, so it adds to
what the server already knows, is written with `to_clock`, and is sent with a
handler like any other value:

```rust
let played = Js::<i32>::seconds_since(game.resumed).plus(game.seconds_played);

view! { <strong {text(played.to_clock())}></strong> }
```

It counts from the server's clock rather than the reader's. The runtime sets
its clock by `/_exos/clock` the way NTP does: the server's answer taken as
halfway through the round trip, and of the last eight the fastest believed.
Until the first is back, the instant of the render stands in. So a phone set a
minute wrong still shows the right time, to within a few milliseconds of every
other screen.

It asks sparingly, since a clubhouse behind one address shares whatever rate
limit is in front of the server: up to four exchanges a second apart when a
clock is first read or the tab is looked at again, one every five minutes
after, and none once a trip took under 20 ms or the server refused one.

It ticks only while something reads it, and on its own second rather than on
the reader's: a clock started a quarter past a whole second turns a quarter
past every second, so two tabs showing it turn it together.

### A time that belongs to a place

A kickoff is at the venue, and every viewer of that fixture list has to see the
same clock time whatever zone they are in. `zone` takes it as the string the
application already has:

```rust
When::time(kickoff).zone("Europe/Berlin")
```

Left off, the reader's own zone is used, which is what a `created` column wants
and what a kickoff must not get. A difference between two instants is the same
difference everywhere, so `When::ago` ignores a zone.

### A date in a message

A time parameter makes the whole message answer with an expression, which is
the type system saying that the zone is not a server fact. `Date`, `Time` and
`Ago` declare which of the three ways the sentence reads it:

```rust
exos::messages! {
    due(when: Date) {
        De = "Fällig am {when}",
        En = "Due on {when}",
    }
}

due(at)
```

The call site says the rest. `due` takes anything that is a `When`, so an
instant on its own is the usual case and the builder covers a sentence whose
time belongs somewhere:

```rust
kickoff_at(When::of(at).long().zone("Europe/Berlin"))
```

`When::of` is the neutral one, because which of the three reads it is the
declaration's to say and is imposed over whatever the call site built: "due on"
and "posted" are properties of the sentence, not of the place it is called
from.

So a message carrying a date cannot go where only a `String` will do, in a
`<title>` or an email body. That is a build failure rather than a wrong time,
and the way out is honest: an application that knows a reader's zone, because
it is in their profile, formats the date itself and passes the string as an
ordinary parameter. Email has no browser and was always going to work that way.

A message cannot carry a date and a count at once. Both are the browser's to
write and a projection crosses on one value; the build says so at the message.

### A control that writes one

`<input type="datetime-local">` hands back a wall clock with no zone, and
turning that into an instant needs exactly the fact the server does not have.
A signal or model field of type `Instant` binds as one, so the control reads
and writes wall clocks and the server receives instants:

```rust
view! {
    <input type="datetime-local" {bind(&starts).zone("Europe/Berlin")}>
}
```

A field that may be left blank is an `Option<Instant>`: an emptied control sends
`null`, which the field reads as `None`.

Say the zone beside the field as well. A reader who cannot see which zone they
are typing in cannot tell what they typed, and nothing in exos writes content
next to a control it was handed.

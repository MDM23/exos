//! Expansion of `messages!`.

use proc_macro2::{Span, TokenStream};
use quote::{ToTokens, format_ident, quote, quote_spanned};
use syn::{
    Attribute, Ident, LitStr, Pat, Path, Token, Type, braced, parenthesized,
    parse::{Parse, ParseStream},
    punctuated::Punctuated,
    spanned::Spanned as _,
    token,
};

mod text;

use crate::messages::text::Template;

/// Where `Locale` is looked for when the invocation does not say.
const CONVENTION: &str = "crate::Locale";

/// The module `locales!` puts one alias per locale in, so that an arm naming a
/// variant is enough to reach that language's categories.
const ALIASES: &str = "__locales";

/// Expands the block into a module of functions, one per message.
pub(crate) fn expand(input: TokenStream) -> TokenStream {
    match syn::parse2::<Declaration>(input).and_then(|declaration| declaration.emit()) {
        Ok(tokens) => tokens,
        Err(error) => error.to_compile_error(),
    }
}

/// The whole invocation.
struct Declaration {
    /// The application's locale set, by convention `crate::Locale`.
    locale: Path,
    messages: Vec<Message>,
}

/// One `items_selected(count: Plural) { … }` entry.
struct Message {
    /// Whatever documentation the message carried. The translations are added
    /// below it, so a message is documented by what it says.
    docs: Vec<Attribute>,
    name: Ident,
    parameters: Vec<Parameter>,
    arms: Vec<Arm>,
}

/// One `count: Plural` in a message's parameter list.
struct Parameter {
    name: Ident,
    kind: Kind,
}

/// What a parameter's values are.
enum Kind {
    /// A count, whose domain is the plural categories of whichever language is
    /// being rendered, and therefore a different type in every arm.
    Plural,
    /// An instant, written in the browser because the zone is not a server
    /// fact. The name says which of the three helpers writes it.
    Instant(&'static str),
    /// A wrapper the call site supplies, which the words a translation puts
    /// between `{terms}` and `{/terms}` are handed to.
    Slot,
    /// Anything else, as the type was written. Boxed because a type dwarfs the
    /// variants beside it.
    Value(Box<Type>),
}

/// Where the count in a message comes from, which is the whole of what a
/// projection changes about writing one.
///
/// Three, because a projecting message is written twice and the half that
/// still resolves here no longer has the count itself: `exos::locale::Counted` has
/// measured and written it by then, since only it knows which side the
/// argument was for.
#[derive(Clone, Copy)]
enum Crossing {
    /// The count the call site handed over.
    Given,
    /// A count already measured, for the half of a projecting message that
    /// still answers here.
    Measured,
    /// No count at all: the browser has it, and the text is projected with a
    /// hole where it goes.
    Crossed,
}

impl Crossing {
    /// What a count interpolates as.
    fn written(self, name: &Ident, locale: &Path, variant: &Ident) -> TokenStream {
        match self {
            Self::Given => quote_spanned! { variant.span() => #locale::#variant.number(#name) },
            Self::Measured => quote! { __written },
            Self::Crossed => quote! { ::exos::HOLE },
        }
    }

    /// What its category is asked of.
    ///
    /// Spanned at the locale, since what the inner `match` looks at is what a
    /// category missing from this language is reported against.
    fn category(self, name: &Ident, aliases: &Path, variant: &Ident) -> TokenStream {
        let aliases = at(aliases, variant.span());

        match self {
            Self::Given => quote_spanned! { variant.span() =>
                #aliases::#variant::category(::exos::locale::Count::magnitude(#name))
            },
            Self::Measured => quote_spanned! { variant.span() =>
                #aliases::#variant::category(__magnitude)
            },
            Self::Crossed => quote_spanned! { variant.span() => *__category },
        }
    }
}

/// One `De { One } = "…"` line.
struct Arm {
    /// The locale, as a variant of the set rather than as a tag.
    locale: Ident,
    /// One pattern per parameter, or `None` where the arm was written without
    /// braces or with `..` and therefore covers every value.
    patterns: Option<Vec<Pat>>,
    text: LitStr,
}

impl Parse for Declaration {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        if input.peek(Token![in]) {
            input.parse::<Token![in]>()?;

            let locale = input.parse::<Path>()?;
            let body;
            braced!(body in input);

            return Ok(Self {
                locale,
                messages: Message::list(&body)?,
            });
        }

        Ok(Self {
            locale: syn::parse_str(CONVENTION)?,
            messages: Message::list(input)?,
        })
    }
}

impl Parse for Message {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let docs = input.call(Attribute::parse_outer)?;

        if let Some(attribute) = docs
            .iter()
            .find(|attribute| !attribute.path().is_ident("doc"))
        {
            return Err(syn::Error::new_spanned(
                attribute,
                "a message takes documentation and nothing else",
            ));
        }

        let name = input.parse::<Ident>()?;

        let parameters = if input.peek(token::Paren) {
            let declared;
            parenthesized!(declared in input);

            Punctuated::<Parameter, Token![,]>::parse_terminated(&declared)?
                .into_iter()
                .collect()
        } else {
            Vec::new()
        };

        let body;
        braced!(body in input);

        Ok(Self {
            docs,
            name,
            parameters,
            arms: Punctuated::<Arm, Token![,]>::parse_terminated(&body)?
                .into_iter()
                .collect(),
        })
    }
}

impl Parse for Parameter {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let name = input.parse::<Ident>()?;
        input.parse::<Token![:]>()?;

        let declared = input.parse::<Type>()?;

        Ok(Self {
            name,
            kind: Kind::of(declared),
        })
    }
}

impl Parse for Arm {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let locale = input.parse::<Ident>()?;

        let patterns = if input.peek(token::Brace) {
            let content;
            braced!(content in input);

            if content.peek(Token![..]) {
                content.parse::<Token![..]>()?;
                None
            } else {
                let patterns: Vec<Pat> = Punctuated::<Pat, Token![,]>::parse_terminated_with(
                    &content,
                    Pat::parse_multi,
                )?
                .into_iter()
                .collect();

                // Beside other patterns, `..` reads as Rust's rest pattern,
                // which we would take for a branch on its parameter and then
                // ask that parameter to be enumerable. Whoever writes
                // `{ One, .. }` means `{ One, _ }`, so we say that instead.
                if let Some(rest) = patterns
                    .iter()
                    .find(|pattern| matches!(pattern, Pat::Rest(_)))
                {
                    return Err(syn::Error::new_spanned(
                        rest,
                        "`..` stands alone, as `De { .. }`, for an arm covering every value; \
                         beside other patterns, write `_` for each parameter the arm does not \
                         branch on",
                    ));
                }

                Some(patterns)
            }
        } else {
            None
        };

        input.parse::<Token![=]>()?;

        Ok(Self {
            locale,
            patterns,
            text: input.parse::<LitStr>()?,
        })
    }
}

impl Kind {
    /// What a parameter declared as `declared` is.
    ///
    /// `Plural` and `Slot` are two type names this macro reads rather than
    /// passes through. Neither stands for a type a message could name: the
    /// categories German has are not the categories Arabic has, and a slot is
    /// whatever closure the call site brings.
    ///
    /// `Date`, `Time` and `Ago` are one type, [`Instant`](exos::Instant), read
    /// three ways. Which way is not something a call site should decide, since
    /// a sentence reads "due on" or "posted" and only one of those is a date.
    fn of(declared: Type) -> Self {
        let named = |name| match &declared {
            Type::Path(path) => path.qself.is_none() && path.path.is_ident(name),
            _ => false,
        };

        if named("Plural") {
            return Self::Plural;
        }

        if named("Slot") {
            return Self::Slot;
        }

        for (written, helper) in [("Ago", "ago"), ("Date", "date"), ("Time", "time")] {
            if named(written) {
                return Self::Instant(helper);
            }
        }

        Self::Value(Box::new(declared))
    }
}

impl Declaration {
    /// The functions, one per message, written where the block was.
    ///
    /// No module around them: a message is called by its own name, and a crate
    /// that wants one puts the block inside a module of its choosing.
    fn emit(&self) -> syn::Result<TokenStream> {
        let locale = &self.locale;
        let aliases = aliases(locale);

        let messages = self
            .messages
            .iter()
            .map(|message| message.emit(locale, &aliases))
            .collect::<syn::Result<Vec<_>>>()?;

        Ok(quote! { #(#messages)* })
    }
}

impl Message {
    /// Every message in the block, which are written one after another with
    /// nothing between them.
    fn list(input: ParseStream<'_>) -> syn::Result<Vec<Self>> {
        let mut messages = Vec::new();

        while !input.is_empty() {
            messages.push(input.parse::<Self>()?);
        }

        Ok(messages)
    }

    /// The function this message becomes.
    fn emit(&self, locale: &Path, aliases: &Path) -> syn::Result<TokenStream> {
        self.check_no_parameter_is_named_after_a_slot()?;
        self.check_every_arm_covers_the_parameters()?;

        let templates = self.templates()?;
        let branched = self.branched();

        self.check_nothing_branches_on_a_wrapper_or_a_time(&branched)?;
        self.check_every_slot_is_wrapped_around_something(&templates)?;
        self.check_every_parameter_is_read(&templates, &branched)?;

        // A sentence with a slot in it is markup, and one without is text that
        // whatever renders it escapes. It is the message rather than the arm
        // that decides, since a function has one return type and a language
        // that needs no emphasis is still the same message.
        let markup = templates
            .iter()
            .any(|template| !template.wrapped().is_empty());

        let answer = if markup {
            quote! { ::exos::Markup }
        } else {
            quote! { ::std::string::String }
        };

        let name = &self.name;
        let docs = self.documentation();
        let assertions = self.assertions(&branched);

        // A time is not a fact this side has, so a message carrying one
        // answers with an expression whichever side it was called from. There
        // is no half that still resolves here and nothing for an argument to
        // decide.
        if let Some((when, helper)) = self.dated(markup)? {
            let inputs = self
                .parameters
                .iter()
                .map(|parameter| parameter.input(false));

            let there = self.crossing(locale, aliases, &templates, &branched, None)?;

            let projected = quote_spanned! { name.span() =>
                match __locale {
                    #(#there)*
                }
            };

            return Ok(quote! {
                #(#assertions)*

                #(#docs)*
                pub fn #name(#(#inputs),*) -> ::exos::Js<::std::string::String> {
                    let __locale = ::exos::locale::<#locale>();
                    let __written = ::exos::Js::into_source(::exos::instant::When::to_js(
                        &::exos::instant::When::read_as(
                            ::core::convert::Into::into(#when),
                            #helper,
                        ),
                    ));
                    let __source: &str = &__written;

                    #projected
                }
            });
        }

        // A message with one count and no slot answers on whichever side the
        // count is on. Two counts have no single answer type to give, and a
        // slot would have to build nodes rather than text, so both keep the
        // signature they have.
        let crossing = match markup {
            false => self.counting(),
            true => None,
        };

        let Some(count) = crossing else {
            let inputs = self
                .parameters
                .iter()
                .map(|parameter| parameter.input(false));
            let arms = self.locales(
                locale,
                aliases,
                &templates,
                &branched,
                markup,
                Crossing::Given,
            )?;

            // The match carries the message's own span, so that a locale
            // nothing translated this into is reported at the message rather
            // than at whichever block it happens to sit in.
            let resolved = quote_spanned! { name.span() =>
                match ::exos::locale::<#locale>() {
                    #(#arms)*
                }
            };

            return Ok(quote! {
                #(#assertions)*

                #(#docs)*
                pub fn #name(#(#inputs),*) -> #answer {
                    #resolved
                }
            });
        };

        let inputs = self
            .parameters
            .iter()
            .map(|parameter| parameter.input(parameter.name == count));

        let here = self.locales(
            locale,
            aliases,
            &templates,
            &branched,
            markup,
            Crossing::Measured,
        )?;
        let there = self.crossing(locale, aliases, &templates, &branched, Some(&count))?;

        let resolved = quote_spanned! { name.span() =>
            match __locale {
                #(#here)*
            }
        };

        let projected = quote_spanned! { name.span() =>
            match __locale {
                #(#there)*
            }
        };

        Ok(quote! {
            #(#assertions)*

            #(#docs)*
            pub fn #name<__Count: ::exos::locale::Counted>(#(#inputs),*) -> __Count::Answer {
                let __locale = ::exos::locale::<#locale>();

                ::exos::locale::Counted::resolve(
                    #count,
                    #locale::symbols(__locale),
                    |__magnitude, __written| #resolved,
                    |__source| #projected,
                )
            }
        })
    }

    /// The count this message projects on, where it has exactly one.
    ///
    /// More than one and there is no single answer type to give: two counts
    /// could be on two sides, and a function has one return type.
    fn counting(&self) -> Option<Ident> {
        let mut counts = self
            .parameters
            .iter()
            .filter(|parameter| matches!(parameter.kind, Kind::Plural));

        let first = counts.next()?;

        match counts.next() {
            Some(_) => None,
            None => Some(first.name.clone()),
        }
    }

    /// One arm per locale, each projecting that language's variants.
    ///
    /// The same arms [`Message::locales`] writes, walked once per category the
    /// language has rather than for the one category a count falls in. What
    /// crosses is therefore one message in one language, which is the whole
    /// point of the argument deciding: `who` stays a server value on the way
    /// out, and only what the browser can change is enumerated.
    fn crossing(
        &self,
        locale: &Path,
        aliases: &Path,
        templates: &[Template],
        branched: &[bool],
        count: Option<&Ident>,
    ) -> syn::Result<Vec<TokenStream>> {
        let counted = self.counted(|name| Crossing::Crossed.written(name, locale, name));
        let mut emitted = Vec::with_capacity(self.arms.len());

        for (variant, arms) in self.grouped() {
            let alone = arms.len() == 1 && self.arms[arms[0]].patterns.is_none();
            let subjects = self.subjects(variant, branched, |name| {
                Crossing::Crossed.category(name, aliases, variant)
            });

            // What this language says, which is one sentence where it has only
            // one and a `match` over the values the server knows where it has
            // several. A message crossing on a time is always this, since a
            // time is never something an arm tells apart.
            let said = |index: usize| templates[index].string(&counted);

            let inner = || {
                let subject = tuple(&subjects, variant.span());

                let arms = arms
                    .iter()
                    .map(|index| {
                        let patterns = self.patterns(*index, variant, aliases, branched)?;
                        let pattern = tuple(&patterns, variant.span());
                        let text = said(*index);

                        Ok(quote_spanned! { variant.span() => #pattern => #text, })
                    })
                    .collect::<syn::Result<Vec<_>>>()?;

                syn::Result::Ok(quote_spanned! { variant.span() =>
                    match #subject { #(#arms)* }
                })
            };

            let counts = count.is_some_and(|count| {
                branched
                    .iter()
                    .zip(&self.parameters)
                    .any(|(branched, parameter)| *branched && parameter.name == *count)
            });

            // A language whose sentence is the same whatever the count is
            // crosses as one variant, under the category every language has.
            // The browser falls back to it, so there is nothing to enumerate
            // and nothing for the table to carry twice.
            if !counts {
                let text = match subjects.is_empty() || alone {
                    true => said(arms[0]),
                    false => inner()?,
                };

                emitted.push(quote! {
                    #locale::#variant => ::exos::project(
                        ::exos::locale::LocaleSet::tag(__locale),
                        ::std::vec![(::exos::locale::PluralCategory::Other, #text)],
                        __source,
                    ),
                });

                continue;
            }

            let inner = inner()?;
            let aliased = at(aliases, variant.span());

            emitted.push(quote_spanned! { variant.span() =>
                #locale::#variant => ::exos::project(
                    ::exos::locale::LocaleSet::tag(__locale),
                    <#aliased::#variant::Plural as ::exos::Enumerable>::ALL
                        .iter()
                        .map(|__category| (
                            ::exos::locale::PluralCategory::from(*__category),
                            #inner,
                        ))
                        .collect(),
                    __source,
                ),
            });
        }

        Ok(emitted)
    }

    /// Each arm's text, with every placeholder checked against the parameter
    /// list.
    fn templates(&self) -> syn::Result<Vec<Template>> {
        let slots: Vec<&Ident> = self
            .parameters
            .iter()
            .filter(|parameter| matches!(parameter.kind, Kind::Slot))
            .map(|parameter| &parameter.name)
            .collect();

        let mut templates = Vec::with_capacity(self.arms.len());

        for arm in &self.arms {
            let template = Template::parse(&arm.text, &slots)?;

            for name in template.interpolated() {
                if !self
                    .parameters
                    .iter()
                    .any(|parameter| parameter.name == *name)
                {
                    return Err(syn::Error::new(
                        arm.text.span(),
                        format!(
                            "`{{{name}}}` names no parameter of `{}`, which takes {}",
                            self.name,
                            self.declared()
                        ),
                    ));
                }
            }

            templates.push(template);
        }

        Ok(templates)
    }

    /// Refuses an arm that says a different number of things than the message
    /// takes.
    ///
    /// An arm is a pattern per parameter, in the order they were declared,
    /// which is what lets a bare `_` stand for the one it did not want to
    /// decide anything about.
    fn check_every_arm_covers_the_parameters(&self) -> syn::Result<()> {
        for arm in &self.arms {
            let Some(patterns) = &arm.patterns else {
                continue;
            };

            if patterns.len() != self.parameters.len() {
                return Err(syn::Error::new(
                    arm.locale.span(),
                    format!(
                        "`{}` takes {}, so an arm names {} of them or `..`, and this one names {}",
                        self.name,
                        self.declared(),
                        self.parameters.len(),
                        patterns.len(),
                    ),
                ));
            }
        }

        Ok(())
    }

    /// Which parameters some arm tells values of apart.
    ///
    /// A parameter every arm writes `_` for is only ever interpolated, so it
    /// stays out of the `match` and is free to be any type that renders.
    fn branched(&self) -> Vec<bool> {
        let mut branched = vec![false; self.parameters.len()];

        for arm in &self.arms {
            let Some(patterns) = &arm.patterns else {
                continue;
            };

            for (branched, pattern) in branched.iter_mut().zip(patterns) {
                *branched |= !matches!(pattern, Pat::Wild(_));
            }
        }

        branched
    }

    /// Refuses a parameter named after a slot every message already has.
    ///
    /// `{b}` and `{i}` are emphasis, and a parameter of that name would take
    /// them away from the one message that could most want them.
    fn check_no_parameter_is_named_after_a_slot(&self) -> syn::Result<()> {
        for parameter in &self.parameters {
            if text::builtin(&parameter.name).is_some() {
                return Err(syn::Error::new(
                    parameter.name.span(),
                    format!(
                        "`{}` is the built-in slot for emphasis, which every message has; give \
                         the parameter another name",
                        parameter.name
                    ),
                ));
            }
        }

        Ok(())
    }

    /// Refuses an arm that tries to tell values of a slot or a time apart.
    ///
    /// A slot is a wrapper rather than a value. There is nothing to compare it
    /// against, and a language that wants different words inside the wrapper
    /// writes different words inside the wrapper.
    ///
    /// A time has values in abundance and none of them here: it is written in
    /// the browser, so a `match` on this side would be looking at an instant
    /// nothing has formatted yet, and picking a sentence by it is picking one
    /// by a fact the reader's calendar decides.
    fn check_nothing_branches_on_a_wrapper_or_a_time(&self, branched: &[bool]) -> syn::Result<()> {
        for (parameter, branched) in self.parameters.iter().zip(branched) {
            if !branched {
                continue;
            }

            let complaint = match parameter.kind {
                Kind::Slot => format!(
                    "`{}` is a slot, which is a wrapper rather than a value, so no arm can tell \
                     one from another; write `_` for it",
                    parameter.name
                ),
                Kind::Instant(_) => format!(
                    "`{}` is a time, which is written in the browser, so no arm here can tell \
                     one from another; write `_` for it",
                    parameter.name
                ),
                Kind::Plural | Kind::Value(_) => continue,
            };

            return Err(syn::Error::new(parameter.name.span(), complaint));
        }

        Ok(())
    }

    /// The instant this message is written around, where it has one.
    ///
    /// An instant is not a server fact, so a message carrying one answers with
    /// an expression whichever side it was called from. What is refused here
    /// is refused because the answer would otherwise have to be two things at
    /// once: a message crosses on one value, and a message that builds nodes
    /// does not cross at all.
    fn dated(&self, markup: bool) -> syn::Result<Option<(&Ident, &'static str)>> {
        let mut times = self
            .parameters
            .iter()
            .filter_map(|parameter| match parameter.kind {
                Kind::Instant(helper) => Some((&parameter.name, helper)),
                _ => None,
            });

        let Some((when, helper)) = times.next() else {
            return Ok(None);
        };

        if let Some((second, _)) = times.next() {
            return Err(syn::Error::new(
                second.span(),
                format!(
                    "`{when}` is already what `{}` crosses on, and a message crosses on one \
                     value; `{second}` would need a second one",
                    self.name
                ),
            ));
        }

        if let Some(count) = self
            .parameters
            .iter()
            .find(|parameter| matches!(parameter.kind, Kind::Plural))
            .map(|parameter| &parameter.name)
        {
            return Err(syn::Error::new(
                count.span(),
                format!(
                    "`{count}` is a count and `{when}` is a time, and both are the browser's to \
                     write, so `{}` would have to cross on two values at once",
                    self.name
                ),
            ));
        }

        if markup {
            return Err(syn::Error::new(
                when.span(),
                format!(
                    "`{}` has a slot in it, so it builds nodes rather than text and cannot be \
                     written in the browser; wrap the projected text at the call site instead",
                    self.name
                ),
            ));
        }

        Ok(Some((when, helper)))
    }

    /// Refuses a translation that drops a slot, or uses one twice.
    ///
    /// The call site supplies one wrapper per slot, so a translation that
    /// leaves the link out fails the build rather than shipping a sentence
    /// nobody can click, and one that opens it twice would need a second
    /// wrapper to be supplied.
    fn check_every_slot_is_wrapped_around_something(
        &self,
        templates: &[Template],
    ) -> syn::Result<()> {
        let slots = self
            .parameters
            .iter()
            .filter(|parameter| matches!(parameter.kind, Kind::Slot));

        for parameter in slots {
            for (arm, template) in self.arms.iter().zip(templates) {
                let wrapped = template
                    .wrapped()
                    .iter()
                    .filter(|name| **name == &parameter.name)
                    .count();

                let complaint = match wrapped {
                    1 => continue,
                    0 => format!(
                        "this translation says nothing between `{{{name}}}` and `{{/{name}}}`, \
                         and a slot is what keeps a sentence whole, so every language wraps \
                         something in it",
                        name = parameter.name
                    ),
                    used => format!(
                        "`{}` is opened {used} times here, and the call site supplies one \
                         wrapper, so a slot wraps one thing",
                        parameter.name
                    ),
                };

                return Err(syn::Error::new(arm.text.span(), complaint));
            }
        }

        Ok(())
    }

    /// Refuses a parameter nothing reads.
    ///
    /// Not a translation that leaves one out, which is ordinary: German says
    /// nothing about who a file is assigned to and English does. This is a
    /// parameter no arm branches on and no translation puts in, which is a
    /// call site handing over a value that cannot reach the text.
    fn check_every_parameter_is_read(
        &self,
        templates: &[Template],
        branched: &[bool],
    ) -> syn::Result<()> {
        for (index, parameter) in self.parameters.iter().enumerate() {
            let read = templates.iter().any(|template| {
                template.interpolated().contains(&&parameter.name)
                    || template.wrapped().contains(&&parameter.name)
            });

            if !branched[index] && !read {
                return Err(syn::Error::new(
                    parameter.name.span(),
                    format!(
                        "nothing reads `{}`: no arm branches on it and no translation puts it in \
                         or wraps anything in it",
                        parameter.name
                    ),
                ));
            }
        }

        Ok(())
    }

    /// The arms of each locale, in the order the locales first appear.
    ///
    /// Gathering them is what lets a message be written as a flat list while
    /// each language decides its own categories, and both sides of a
    /// projection read the same grouping.
    fn grouped(&self) -> Vec<(&Ident, Vec<usize>)> {
        let mut grouped: Vec<(&Ident, Vec<usize>)> = Vec::new();

        for (index, arm) in self.arms.iter().enumerate() {
            match grouped
                .iter_mut()
                .find(|(variant, _)| *variant == &arm.locale)
            {
                Some((_, arms)) => arms.push(index),
                None => grouped.push((&arm.locale, vec![index])),
            }
        }

        grouped
    }

    /// One outer arm per locale, in the order the locales first appear.
    ///
    /// Arms of one locale are gathered into a single arm holding a `match` of
    /// their own, which is what lets a message be written as a flat list while
    /// each language decides its own categories.
    fn locales(
        &self,
        locale: &Path,
        aliases: &Path,
        templates: &[Template],
        branched: &[bool],
        markup: bool,
        count: Crossing,
    ) -> syn::Result<Vec<TokenStream>> {
        let text = |template: &Template, formatted: text::Written<'_>| {
            if markup {
                template.markup(formatted)
            } else {
                template.string(formatted)
            }
        };

        let mut emitted = Vec::with_capacity(self.arms.len());

        for (variant, arms) in self.grouped() {
            let alone = arms.len() == 1 && self.arms[arms[0]].patterns.is_none();
            let subjects = self.subjects(variant, branched, |name| {
                count.category(name, aliases, variant)
            });
            let counted = self.counted(|name| count.written(name, locale, variant));

            if subjects.is_empty() || alone {
                if let Some(second) = arms.get(1) {
                    return Err(syn::Error::new(
                        self.arms[*second].locale.span(),
                        format!(
                            "`{variant}` is already answered by an earlier arm, and nothing here \
                             tells the two apart"
                        ),
                    ));
                }

                let text = text(&templates[arms[0]], &counted);
                emitted.push(quote! { #locale::#variant => #text, });

                continue;
            }

            let subject = tuple(&subjects, variant.span());

            let inner = arms
                .iter()
                .map(|index| {
                    let patterns = self.patterns(*index, variant, aliases, branched)?;
                    let pattern = tuple(&patterns, variant.span());
                    let text = text(&templates[*index], &counted);

                    Ok(quote_spanned! { variant.span() => #pattern => #text, })
                })
                .collect::<syn::Result<Vec<_>>>()?;

            // Spanned at the locale, so that a category this language has and
            // this message left out is reported where that language is.
            emitted.push(quote_spanned! { variant.span() =>
                #locale::#variant => match #subject {
                    #(#inner)*
                },
            });
        }

        Ok(emitted)
    }

    /// How this locale writes the counts the message puts into a sentence.
    ///
    /// A count is the one number a message knows is a number, so it is the one
    /// that goes in with the language's own digits and separators rather than
    /// with Rust's. Everything else a call site interpolates is written the way
    /// it displays, since a message cannot tell a quantity from an identifier.
    ///
    /// `written` says what it goes in as, which is the language's own
    /// formatting where the count is known and [`HOLE`](exos::HOLE) where the
    /// browser will supply it.
    ///
    /// A time is the other value the browser supplies, and it is never written
    /// here: it reaches this only from a projection, with a hole where the
    /// formatted date goes.
    fn counted(&self, written: impl Fn(&Ident) -> TokenStream) -> Vec<(&Ident, TokenStream)> {
        self.parameters
            .iter()
            .filter(|parameter| matches!(parameter.kind, Kind::Plural | Kind::Instant(_)))
            .map(|parameter| (&parameter.name, written(&parameter.name)))
            .collect()
    }

    /// What one locale's inner `match` looks at, one term per branched
    /// parameter.
    ///
    /// `category` says how a count reaches its category: asked of the count
    /// where there is one, and the category itself where a projection is
    /// walking them.
    fn subjects(
        &self,
        variant: &Ident,
        branched: &[bool],
        category: impl Fn(&Ident) -> TokenStream,
    ) -> Vec<TokenStream> {
        self.parameters
            .iter()
            .zip(branched)
            .filter(|(_, branched)| **branched)
            .map(|(parameter, _)| {
                let name = &parameter.name;

                match parameter.kind {
                    // The category this language puts the count in, which is
                    // that language's own type. Spanned at the locale, since
                    // what this is matched against is what a category missing
                    // from this language is reported against.
                    Kind::Plural => category(name),
                    // By reference, so that a parameter which is matched can
                    // still be interpolated, whatever it is. A slot never
                    // reaches this, having been refused as something to
                    // branch on above, and neither does a time.
                    Kind::Instant(_) | Kind::Slot | Kind::Value(_) => {
                        quote_spanned! { variant.span() => &#name }
                    }
                }
            })
            .collect()
    }

    /// One arm's patterns, in the same order as [`Message::subjects`].
    fn patterns(
        &self,
        index: usize,
        variant: &Ident,
        aliases: &Path,
        branched: &[bool],
    ) -> syn::Result<Vec<TokenStream>> {
        let arm = &self.arms[index];

        self.parameters
            .iter()
            .enumerate()
            .filter(|(index, _)| branched[*index])
            .map(|(index, parameter)| {
                let Some(patterns) = &arm.patterns else {
                    return Ok(quote! { _ });
                };

                let domain = match &parameter.kind {
                    Kind::Plural => quote! { #aliases::#variant::Plural },
                    Kind::Value(declared) => declared.to_token_stream(),
                    // Neither a slot nor a time has values to name, both being
                    // refused above, so there is nothing here to qualify a
                    // name with.
                    Kind::Instant(_) | Kind::Slot => TokenStream::new(),
                };

                qualify(&patterns[index], &domain)
            })
            .collect()
    }

    /// That every type an arm tells values of apart has values to tell apart.
    ///
    /// A bound rather than a check inside this macro, so that getting it wrong
    /// is the ordinary trait error, at the type the message declared.
    fn assertions(&self, branched: &[bool]) -> Vec<TokenStream> {
        self.parameters
            .iter()
            .zip(branched)
            .filter_map(|(parameter, branched)| match &parameter.kind {
                Kind::Value(declared) if *branched => Some(quote_spanned! { declared.span() =>
                    const _: fn() = || {
                        fn enumerable<T: ::exos::Enumerable>() {}
                        enumerable::<#declared>();
                    };
                }),
                _ => None,
            })
            .collect()
    }

    /// What the message says, in every language it was written in.
    ///
    /// Whatever documentation the message carried comes first, so that a note
    /// about where a sentence is used stays the summary, and the translations
    /// follow it as a list. Where the function came from goes last, since
    /// nothing around it says so once the block expands into plain functions.
    fn documentation(&self) -> Vec<TokenStream> {
        let mut docs: Vec<TokenStream> = Vec::new();

        if self.docs.is_empty() {
            let summary = format!("The `{}` message.", self.name);
            docs.push(quote! { #[doc = #summary] });
        } else {
            docs.extend(self.docs.iter().map(ToTokens::to_token_stream));
        }

        docs.push(quote! { #[doc = ""] });

        for arm in &self.arms {
            let patterns = arm.patterns.as_ref().map(|patterns| {
                let written = patterns
                    .iter()
                    .map(|pattern| pattern.to_token_stream().to_string())
                    .collect::<Vec<_>>()
                    .join(", ");

                format!(" {{ {written} }}")
            });

            let line = format!(
                "- `{}{}`: `{}`",
                arm.locale,
                patterns.unwrap_or_default(),
                arm.text.value()
            );

            docs.push(quote! { #[doc = #line] });
        }

        docs.push(quote! { #[doc = ""] });
        docs.push(quote! {
            #[doc = "Generated by `exos::messages!`, and reads `exos::locale()`: \
                     outside a request, or inside a live fragment, it panics."]
        });

        docs
    }

    /// The parameter list, as a phrase an error message can end with.
    fn declared(&self) -> String {
        if self.parameters.is_empty() {
            return String::from("no parameters");
        }

        let names: Vec<String> = self
            .parameters
            .iter()
            .map(|parameter| format!("`{}`", parameter.name))
            .collect();

        names.join(", ")
    }
}

impl Parameter {
    /// How the parameter arrives at the generated function.
    ///
    /// The count a message projects on arrives as whatever decides the side,
    /// which is the one parameter whose type the message does not fix.
    fn input(&self, crossing: bool) -> TokenStream {
        let name = &self.name;

        match &self.kind {
            Kind::Plural if crossing => quote! { #name: __Count },
            Kind::Plural => quote! { #name: impl ::exos::locale::Count },
            // The wrapper, which is handed the words the translation put
            // inside it and answers with them wrapped. Once, because that is
            // how often a slot is written.
            Kind::Slot => quote! {
                #name: impl ::core::ops::FnOnce(::exos::Markup) -> ::exos::Markup
            },
            // An instant, or a `When` where the call site has something to say
            // about the form or the zone. Which of the three helpers reads it
            // is not one of those things: a sentence says "due on" or "posted"
            // whoever calls it, so the declaration wins below.
            Kind::Instant(_) => quote! { #name: impl ::core::convert::Into<::exos::instant::When> },
            Kind::Value(declared) => quote! { #name: #declared },
        }
    }
}

/// Where the aliases for `locale`'s languages are.
///
/// Beside the locale set itself, since that is where `locales!` expanded.
fn aliases(locale: &Path) -> Path {
    let mut path = locale.clone();

    path.segments.pop();
    path.segments.push(format_ident!("{ALIASES}").into());

    path
}

/// One term, or a tuple of them.
///
/// Carrying `span`, because what a `match` is reported at is the span from the
/// first token of what it looks at to the last, and a tuple built anywhere
/// else would report the whole block.
fn tuple(terms: &[TokenStream], span: Span) -> TokenStream {
    match terms {
        [only] => quote! { #only },
        terms => quote_spanned! { span => (#(#terms),*) },
    }
}

/// The same path, reported wherever `span` is.
///
/// `crate::Locale` is a convention rather than something anybody wrote, so the
/// path to a language's categories starts life with no span of its own, and a
/// `match` looking at one would be reported at the invocation instead of at
/// the locale.
fn at(path: &Path, span: Span) -> Path {
    let mut path = path.clone();

    for segment in &mut path.segments {
        segment.ident.set_span(span);
    }

    path
}

/// Reads a pattern as a value of the domain the parameter was declared with.
///
/// A bare name in an arm is a value rather than a binding, which is what makes
/// `De { One }` mean the category and not "call whatever this is `One`". The
/// wildcard stays a wildcard, an alternative qualifies each of its sides, and
/// anything already written out is left alone.
fn qualify(pattern: &Pat, domain: &TokenStream) -> syn::Result<TokenStream> {
    match pattern {
        Pat::Wild(_) => Ok(quote! { _ }),
        Pat::Or(alternatives) => {
            let cases = alternatives
                .cases
                .iter()
                .map(|case| qualify(case, domain))
                .collect::<syn::Result<Vec<_>>>()?;

            Ok(quote! { #(#cases)|* })
        }
        Pat::Ident(name) if name.subpat.is_none() && name.by_ref.is_none() => {
            let value = &name.ident;

            Ok(quote_spanned! { name.span() => #domain::#value })
        }
        pattern => Ok(pattern.to_token_stream()),
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "a failing assertion is the point of a test"
)]
mod tests {
    use super::*;

    fn expand_ok(input: &str) -> String {
        expand(input.parse().expect("valid input")).to_string()
    }

    #[test]
    fn a_message_becomes_a_function_that_reads_the_locale() {
        let expanded = expand_ok(r#"clear { De = "Aufheben", En = "Clear", }"#);

        assert!(!expanded.contains("mod"), "{expanded}");
        assert!(expanded.contains("pub fn clear ()"));
        assert!(expanded.contains(":: exos :: locale :: < crate :: Locale > ()"));
        assert!(expanded.contains(
            r#"crate :: Locale :: De => :: std :: string :: String :: from ("Aufheben")"#
        ));
    }

    /// The inner match is over the language's own categories, reached through
    /// the variant the arm named rather than through a tag this macro cannot
    /// see.
    #[test]
    fn a_count_branches_on_the_category_of_the_language_being_rendered() {
        let expanded = expand_ok(
            r#"items(count: Plural) {
                De { One } = "{count} Element",
                De { _ } = "{count} Elemente",
            }"#,
        );

        assert!(
            expanded.contains("crate :: __locales :: De :: category (__magnitude)"),
            "{expanded}"
        );
        assert!(expanded.contains("crate :: __locales :: De :: Plural :: One =>"));
    }

    /// And where the count is the browser's, the same arms are walked once per
    /// category the language has, so what crosses is this message in this
    /// language and nothing else.
    #[test]
    fn a_projected_count_crosses_as_the_variants_of_its_own_language() {
        let expanded = expand_ok(
            r#"items(count: Plural) {
                De { One } = "{count} Element",
                De { _ } = "{count} Elemente",
            }"#,
        );

        assert!(
            expanded
                .contains("< crate :: __locales :: De :: Plural as :: exos :: Enumerable > :: ALL"),
            "{expanded}"
        );
        assert!(
            expanded.contains(r#"format ! ("{count} Element" , count = :: exos :: HOLE)"#),
            "{expanded}"
        );
        assert!(expanded.contains(":: exos :: project ("), "{expanded}");
    }

    /// A language that says the same thing whatever the count is crosses as
    /// one variant rather than as several copies of it.
    #[test]
    fn a_language_that_does_not_count_crosses_once() {
        let expanded = expand_ok(r#"items(count: Plural) { Ja { _ } = "{count}件", }"#);

        assert!(
            expanded.contains(":: exos :: locale :: PluralCategory :: Other"),
            "{expanded}"
        );
        assert!(!expanded.contains("Enumerable > :: ALL"), "{expanded}");
    }

    /// A count is the one number a message knows is a number, so it goes into
    /// the sentence through the language rather than through `Display`. Where
    /// the message projects, the writing has happened one step earlier, in
    /// whichever half of `Counted` the argument picked.
    #[test]
    fn a_count_is_written_the_way_the_language_being_rendered_writes_one() {
        let expanded = expand_ok(
            r#"items(count: Plural, of: Plural) {
                De { _, _ } = "{count} von {of}",
            }"#,
        );

        assert!(
            expanded.contains(
                r#"format ! ("{count} von {of}" , count = crate :: Locale :: De . number (count)"#
            ),
            "{expanded}"
        );

        let projecting = expand_ok(
            r#"items(count: Plural) {
                De { _ } = "{count} Elemente",
            }"#,
        );

        assert!(
            projecting.contains("crate :: Locale :: symbols (__locale)"),
            "{projecting}"
        );
        assert!(
            projecting.contains(r#"format ! ("{count} Elemente" , count = __written)"#),
            "{projecting}"
        );
    }

    /// Anything else is written the way it displays, because a message cannot
    /// tell a quantity from an identifier.
    #[test]
    fn a_number_that_is_not_a_count_is_left_to_display_itself() {
        let expanded = expand_ok(r#"row(id: u32) { En = "no. {id}", }"#);

        assert!(expanded.contains(r#"format ! ("no. {id}")"#), "{expanded}");
    }

    /// The whole of what a call site says about a count is that it is a whole
    /// number, so `len()` and a literal both go in without a cast. A message
    /// with one asks for a little less than that, since an expression for a
    /// count is also a count from where the call site is standing.
    #[test]
    fn a_count_arrives_as_any_whole_number() {
        let two =
            expand_ok(r#"items(count: Plural, of: Plural) { En { _, _ } = "{count}/{of}", }"#);

        assert!(
            two.contains("count : impl :: exos :: locale :: Count"),
            "{two}"
        );

        let one = expand_ok(r#"items(count: Plural) { En { _ } = "{count}", }"#);

        assert!(
            one.contains("< __Count : :: exos :: locale :: Counted >"),
            "{one}"
        );
        assert!(one.contains("-> __Count :: Answer"), "{one}");
    }

    #[test]
    fn a_parameter_that_is_only_interpolated_stays_out_of_the_match() {
        let expanded = expand_ok(
            r#"greeting(name: &str, count: Plural) {
                En { _, One } = "{name}, one message",
                En { _, _ } = "{name}, {count} messages",
            }"#,
        );

        assert!(expanded.contains("name : & str"));
        assert!(!expanded.contains("& name"), "{expanded}");
    }

    /// Both parameters are told apart, so both are looked at, and an arm that
    /// says nothing about one says `_` for it.
    #[test]
    fn several_branched_parameters_are_matched_as_a_tuple() {
        let expanded = expand_ok(
            r#"assigned(to: Assignee, count: Plural) {
                En { Me, One } = "one file for you",
                En { _, _ } = "files",
            }"#,
        );

        assert!(expanded.contains("match (& to , crate :: __locales :: En :: category"));
        assert!(
            expanded.contains("(Assignee :: Me , crate :: __locales :: En :: Plural :: One) =>")
        );
    }

    /// Enumerating a domain is what stage three needs to project one, and
    /// carrying it as a bound makes a domain that cannot be enumerated an
    /// ordinary trait error rather than a rule inside this macro.
    #[test]
    fn a_type_that_is_branched_on_has_to_be_enumerable() {
        let expanded =
            expand_ok(r#"assigned(to: Assignee) { En { Me } = "you", En { _ } = "x", }"#);

        assert!(expanded.contains("enumerable :: < Assignee > ()"));
    }

    #[test]
    fn a_type_that_is_only_interpolated_is_asked_for_nothing() {
        let expanded = expand_ok(r#"hello(name: &str) { En = "Hello {name}", }"#);

        assert!(!expanded.contains("enumerable"));
    }

    /// An arm with nothing to decide is the text, without a match around it.
    #[test]
    fn a_locale_that_says_one_thing_says_it_without_looking() {
        let expanded = expand_ok(
            r#"assigned(count: Plural) {
                De { .. } = "…",
                En { One } = "one",
                En { _ } = "many",
            }"#,
        );

        assert!(
            expanded
                .contains(r#"crate :: Locale :: De => :: std :: string :: String :: from ("…")"#)
        );
    }

    #[test]
    fn a_message_can_be_written_against_a_locale_set_somewhere_else() {
        let expanded = expand_ok(r#"in shop::Locale { clear { En = "Clear", } }"#);

        assert!(expanded.contains(":: exos :: locale :: < shop :: Locale > ()"));
        assert!(expanded.contains("shop :: Locale :: En"));
    }

    #[test]
    fn the_translations_are_the_documentation() {
        let expanded = expand_ok(r#"clear { De = "Aufheben", En = "Clear", }"#);

        assert!(
            expanded.contains(r#"doc = "- `De`: `Aufheben`""#),
            "{expanded}"
        );
    }

    #[test]
    fn a_placeholder_naming_no_parameter_is_refused() {
        let expanded = expand_ok(r#"items(count: Plural) { En { _ } = "{total} items", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("names no parameter"));
    }

    #[test]
    fn an_arm_that_does_not_name_every_parameter_is_refused() {
        let expanded =
            expand_ok(r#"assigned(to: Assignee, count: Plural) { En { One } = "{count}", }"#);

        assert!(expanded.contains("compile_error"));
    }

    /// `..` beside another pattern would branch on the parameter it stands
    /// for, so it is refused with the `_` that was meant.
    #[test]
    fn a_rest_beside_other_patterns_is_refused() {
        let expanded = expand_ok(
            r#"needed(count: Plural, tenants: &str) {
                En { One, .. } = "{tenants} needs",
                En { .. } = "{tenants} need {count}",
            }"#,
        );

        assert!(expanded.contains("compile_error"), "{expanded}");
        assert!(expanded.contains("write `_`"), "{expanded}");
    }

    /// A value a call site is asked for and no language can reach is a
    /// parameter somebody meant to write into a sentence.
    #[test]
    fn a_parameter_nothing_reads_is_refused() {
        let expanded =
            expand_ok(r#"items(count: Plural, total: u32) { En { _, _ } = "{count}", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("nothing reads `total`"));
    }

    #[test]
    fn a_second_arm_for_a_locale_with_nothing_to_decide_is_refused() {
        let expanded = expand_ok(r#"clear { En = "Clear", En = "Again", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("already answered"));
    }

    // ---- slots --------------------------------------------------------------

    /// A wrapper in and markup out, which is what lets the href, the classes
    /// and the routing stay in Rust while the words stay in the sentence.
    #[test]
    fn a_slot_arrives_as_a_wrapper_and_the_message_answers_with_markup() {
        let expanded = expand_ok(
            r#"accept(terms: Slot) {
                En = "Please accept the {terms}terms{/terms}.",
            }"#,
        );

        assert!(
            expanded.contains(
                "terms : impl :: core :: ops :: FnOnce (:: exos :: Markup) -> :: exos :: Markup"
            ),
            "{expanded}"
        );
        assert!(expanded.contains("-> :: exos :: Markup"), "{expanded}");
    }

    /// One return type per function, so a language that needs no emphasis
    /// answers with markup all the same.
    #[test]
    fn a_slot_in_one_language_makes_every_language_markup() {
        let expanded = expand_ok(r#"greeting { De = "Hallo", En = "{b}Hello{/b}", }"#);

        assert!(expanded.contains("-> :: exos :: Markup"));
        assert!(
            expanded.contains(
                r#"crate :: Locale :: De => :: exos :: Markup (:: std :: string :: String :: from ("Hallo"))"#
            ),
            "{expanded}"
        );
    }

    #[test]
    fn a_message_without_a_slot_is_still_a_string() {
        let expanded = expand_ok(r#"clear { En = "Clear", }"#);

        assert!(expanded.contains("-> :: std :: string :: String"));
        assert!(!expanded.contains("Markup"));
    }

    /// A translation that drops the link ships a sentence nobody can click, so
    /// it fails the build instead.
    #[test]
    fn a_translation_that_leaves_a_slot_out_is_refused() {
        let expanded = expand_ok(
            r#"accept(terms: Slot) {
                De = "Bitte akzeptieren.",
                En = "Please accept the {terms}terms{/terms}.",
            }"#,
        );

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("says nothing between"), "{expanded}");
    }

    #[test]
    fn a_translation_that_opens_a_slot_twice_is_refused() {
        let expanded = expand_ok(
            r#"accept(terms: Slot) {
                En = "{terms}these{/terms} and {terms}those{/terms}",
            }"#,
        );

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("opened 2 times"), "{expanded}");
    }

    #[test]
    fn nothing_branches_on_a_slot() {
        let expanded = expand_ok(
            r#"accept(terms: Slot) {
                En { Something } = "{terms}terms{/terms}",
            }"#,
        );

        assert!(expanded.contains("compile_error"));
        assert!(
            expanded.contains("wrapper rather than a value"),
            "{expanded}"
        );
    }

    /// Emphasis is available in every message, so a parameter cannot take the
    /// name away from one.
    #[test]
    fn a_parameter_named_after_a_built_in_slot_is_refused() {
        let expanded = expand_ok(r#"row(b: u32) { En = "{b}", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("built-in slot"), "{expanded}");
    }

    /// A time is never a fact this side has, so the message answers with an
    /// expression and there is no half of it that resolves here.
    #[test]
    fn a_time_makes_the_whole_message_cross() {
        let expanded = expand_ok(r#"due(when: Date) { De = "Fällig am {when}", }"#);

        assert!(
            expanded.contains(
                "pub fn due (when : impl :: core :: convert :: Into < :: exos :: instant :: When >)"
            ),
            "{expanded}"
        );
        assert!(
            expanded.contains("-> :: exos :: Js < :: std :: string :: String >"),
            "{expanded}"
        );
        assert!(
            expanded.contains(
                r#":: exos :: instant :: When :: read_as (:: core :: convert :: Into :: into (when) , "date""#
            ),
            "{expanded}"
        );
        assert!(
            expanded.contains(r#"format ! ("Fällig am {when}" , when = :: exos :: HOLE)"#),
            "{expanded}"
        );
    }

    /// Which of the three ways the browser writes one is the message's to say:
    /// a sentence reads "due on" or "posted", and only one of those is a date.
    /// It is imposed rather than passed, so a call site that brought a zone or
    /// a form keeps them and cannot change which helper reads them.
    #[test]
    fn how_a_time_is_written_is_declared_beside_it() {
        let expanded = expand_ok(r#"posted(when: Ago) { En = "Posted {when}", }"#);

        assert!(
            expanded.contains(r#"read_as (:: core :: convert :: Into :: into (when) , "ago""#),
            "{expanded}"
        );
    }

    /// The sentence around it is still chosen here, where the server's own
    /// dimensions are known. Only the date is left to the browser.
    #[test]
    fn a_server_dimension_beside_a_time_is_resolved_before_it_crosses() {
        let expanded = expand_ok(
            r#"posted(to: Assignee, when: Ago) {
                En { Me, _ } = "You posted this {when}",
                En { _, _ } = "Posted {when}",
            }"#,
        );

        assert!(expanded.contains("match & to"), "{expanded}");
        assert!(
            expanded.contains(":: exos :: locale :: PluralCategory :: Other"),
            "{expanded}"
        );
        assert!(!expanded.contains("Enumerable > :: ALL"), "{expanded}");
    }

    /// Two client dimensions would need a key per combination and a return
    /// type that is an expression when any argument is one. Neither is built,
    /// and a message that wants both is told so rather than crossing wrongly.
    #[test]
    fn a_count_and_a_time_in_one_message_are_refused() {
        let expanded =
            expand_ok(r#"due(count: Plural, when: Date) { En = "{count} due {when}", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("two values at once"), "{expanded}");
    }

    /// A message with a slot builds nodes rather than text, and a projection
    /// writes text.
    #[test]
    fn a_slot_beside_a_time_is_refused() {
        let expanded =
            expand_ok(r#"due(link: Slot, when: Date) { En = "{link}due{/link} {when}", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(
            expanded.contains("builds nodes rather than text"),
            "{expanded}"
        );
    }

    #[test]
    fn nothing_branches_on_a_time() {
        let expanded = expand_ok(r#"due(when: Date) { En { Something } = "{when}", }"#);

        assert!(expanded.contains("compile_error"));
        assert!(expanded.contains("written in the browser"), "{expanded}");
    }
}

//! Expansion of the method attributes.

use proc_macro2::{Span, TokenStream};
use quote::quote;
use syn::{
    FnArg, Ident, ItemFn, LitStr, PathArguments, Token, Type,
    parse::{ParseStream, Parser as _},
};

/// Expands one method attribute into the function, its registration and the
/// typed caller that goes with it.
pub(crate) fn expand(attribute: TokenStream, item: TokenStream, method: &str) -> TokenStream {
    let (path, sticky_query) = match flagged.parse2(attribute) {
        Ok(parsed) => parsed,
        Err(error) => return error.to_compile_error(),
    };

    if !path.value().starts_with('/') {
        return syn::Error::new(path.span(), "a route path starts with `/`").to_compile_error();
    }

    let function = match syn::parse2::<ItemFn>(item) {
        Ok(function) => function,
        Err(error) => return error.to_compile_error(),
    };

    let name = &function.sig.ident;
    let method = Ident::new(method, name.span());
    let caller = caller(&function, &path, &method, sticky_query);

    quote! {
        #function

        // An anonymous const so the submission cannot collide with anything
        // the user named, and so it stays out of the docs.
        const _: () = {
            ::exos::inventory::submit! {
                ::exos::RouteEntry::new(#path, || ::exos::axum::routing::#method(#name))
            }
        };

        #caller
    }
}

/// Reads the path and, after it, the one flag a route takes: `sticky_query`,
/// which makes every link to the route one.
fn flagged(input: ParseStream<'_>) -> syn::Result<(LitStr, bool)> {
    let path = input.parse()?;
    let sticky_query = input.parse::<Option<Token![,]>>()?.is_some() && !input.is_empty();

    if sticky_query {
        let flag: Ident = input.parse()?;
        if flag != "sticky_query" {
            return Err(syn::Error::new(
                flag.span(),
                "the one flag a route takes is `sticky_query`",
            ));
        }
    }

    Ok((path, sticky_query))
}

/// Builds `mod <name> { pub fn <method>(..) }` from the handler's signature.
///
/// A module and a function may share a name, since they live in different
/// namespaces, so `favorite::post(..)` sits beside `async fn favorite`.
///
/// Only the extractors a caller can supply are understood: `Path<T>` becomes a
/// positional argument, and `Model<T>` or `Json<T>` becomes the payload.
/// Anything else is server-side and simply is not part of the client-visible
/// signature.
fn caller(function: &ItemFn, path: &LitStr, method: &Ident, sticky_query: bool) -> TokenStream {
    let name = &function.sig.ident;
    let (path_types, body_type) = extractors(function);
    let (format, arguments, written) = template(path, name.span());

    // A path parameter the signature does not account for would silently
    // produce a broken URL, so refuse rather than guess.
    if arguments.len() != path_types.len() {
        let message = format!(
            "the path has {} parameter(s) but the handler destructures {} through `Path<..>`, \
             so the typed caller cannot be generated",
            arguments.len(),
            path_types.len()
        );

        return quote! { compile_error!(#message); };
    }

    // Built as one list: appending the body after `#(#params,)*` would leave a
    // stray comma whenever either side is empty.
    let path_parameters: Vec<TokenStream> = arguments
        .iter()
        .zip(&path_types)
        .map(|(ident, ty)| quote! { #ident: #ty })
        .collect();

    let mut parameters = path_parameters.clone();

    let body = match &body_type {
        Some(ty) => {
            parameters.push(quote! { body: &impl ::exos::js::IntoPayload<#ty> });
            quote! {
                ::std::option::Option::Some(::exos::js::IntoPayload::payload(body)),
                ::exos::js::IntoPayload::key(body)
            }
        }
        None => quote! { ::std::option::Option::None, ::std::option::Option::None },
    };

    let method_name = method.to_string();
    let summary = format!(
        "Records a call to `{} {}`. Only valid inside a handler.",
        method_name.to_uppercase(),
        path.value()
    );

    let url_summary = format!(
        "The URL of `{}`, under the application's base.",
        path.value()
    );

    let link_summary = format!("An `<a>` pointing at `{}`.", path.value());
    let sticky = sticky_query.then(|| quote! { .sticky_query() });

    quote! {
        #[doc = concat!("Typed client-side caller for [`", stringify!(#name), "`].")]
        #[allow(non_snake_case, unused_imports)]
        pub mod #name {
            use super::*;

            #[doc = #url_summary]
            ///
            /// Built from the route's own path and the types its handler
            /// destructures, so a renamed route or a changed parameter breaks
            /// every link to it rather than producing one that 404s.
            pub fn url(#(#path_parameters),*) -> ::std::string::String {
                ::exos::url(::std::format!(#format, #(#written),*))
            }

            #[doc = #link_summary]
            ///
            /// The `href`, and `aria-current="page"` where this is the page
            /// being rendered, so a nav bar marks where it is without every
            /// template that draws one being told which page that is.
            ///
            /// [`section`](::exos::attributes::Link::section) marks it while a page below
            /// it is being read as well, which is what a nav bar's link to a
            /// section wants. A route declared `sticky_query` opens with the
            /// query it was last left with; see
            /// [`sticky_query`](::exos::attributes::Link::sticky_query).
            pub fn link(#(#path_parameters),*) -> ::exos::attributes::Link {
                ::exos::attributes::Link::to(url(#(#arguments),*))#sticky
            }

            #[doc = #summary]
            pub fn #method(#(#parameters),*) {
                ::exos::js::call(#method_name, &url(#(#arguments),*), #body);
            }
        }
    }
}

/// The `Path<T>` and body types in a handler's signature.
///
/// A path with several parameters is one `Path` of a tuple, since axum hands
/// the whole path to each `Path` it finds, so each element of the tuple is a
/// parameter of its own, in the order the path names them. A struct would
/// name them, but by fields the macro cannot see, so it is refused like any
/// other count that does not add up.
///
/// Both body extractors count. `Model<T>` is the one an action uses, and
/// `Json<T>` stays for a body something other than this crate's client wrote;
/// which of them a handler names does not change what the caller looks like,
/// because [`IntoPayload`] is what decides the shape either way.
fn extractors(function: &ItemFn) -> (Vec<syn::GenericArgument>, Option<syn::GenericArgument>) {
    let mut path_types = Vec::new();
    let mut body_type = None;

    for input in &function.sig.inputs {
        let FnArg::Typed(typed) = input else {
            continue;
        };
        let Type::Path(type_path) = &*typed.ty else {
            continue;
        };
        let Some(segment) = type_path.path.segments.last() else {
            continue;
        };

        let inner = match &segment.arguments {
            PathArguments::AngleBracketed(arguments) => arguments.args.first().cloned(),
            _ => None,
        };

        match (segment.ident.to_string().as_str(), inner) {
            ("Path", Some(syn::GenericArgument::Type(Type::Tuple(tuple)))) => {
                path_types.extend(tuple.elems.into_iter().map(syn::GenericArgument::Type));
            }
            ("Path", Some(inner)) => path_types.push(inner),
            ("Json" | "Model", Some(inner)) => body_type = Some(inner),
            _ => {}
        }
    }

    (path_types, body_type)
}

/// Turns `/files/{id}/favorite` into a format string, its arguments, and how
/// each argument is written into it.
///
/// A parameter is percent-encoded as one segment, so a value carrying `/`, `?`
/// or a percent sign names itself rather than reshaping the URL. A wildcard
/// (`{*rest}`) is a path and keeps its separators, which is the whole of the
/// difference between the two.
fn template(path: &LitStr, span: Span) -> (String, Vec<Ident>, Vec<TokenStream>) {
    let value = path.value();
    let mut format = String::new();
    let mut arguments = Vec::new();
    let mut written = Vec::new();

    for segment in value.split('/').skip(1) {
        format.push('/');

        let Some(name) = segment
            .strip_prefix('{')
            .and_then(|it| it.strip_suffix('}'))
        else {
            format.push_str(segment);
            continue;
        };

        let argument = Ident::new(&format!("p{}", arguments.len()), span);

        written.push(if name.starts_with('*') {
            quote! { ::exos::url::segments(&#argument) }
        } else {
            quote! { ::exos::url::segment(&#argument) }
        });

        arguments.push(argument);
        format.push_str("{}");
    }

    (format, arguments, written)
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "a failing assertion is the point of a test"
)]
mod tests {
    use super::*;

    fn expand_ok(attribute: &str, item: &str) -> String {
        let attribute: TokenStream = attribute.parse().expect("valid attribute");
        let item: TokenStream = item.parse().expect("valid item");
        expand(attribute, item, "get").to_string()
    }

    fn parts(path: &str) -> (String, usize) {
        let literal = LitStr::new(path, Span::call_site());
        let (format, arguments, _) = template(&literal, Span::call_site());
        (format, arguments.len())
    }

    #[test]
    fn keeps_the_function_and_adds_a_registration() {
        let expanded = expand_ok(r#""/files""#, "async fn files() {}");

        assert!(expanded.contains("async fn files"));
        assert!(expanded.contains("RouteEntry"));
        assert!(expanded.contains("routing :: get"));
    }

    #[test]
    fn generates_a_module_holding_the_typed_caller() {
        let expanded = expand_ok(r#""/files""#, "async fn files() {}");

        assert!(expanded.contains("pub mod files"));
        assert!(expanded.contains("pub fn get"));
    }

    /// A link to a route is built from the same path and the same types the
    /// caller is, so renaming the route breaks every link to it rather than
    /// leaving one that 404s.
    #[test]
    fn generates_a_url_from_the_path_parameters_alone() {
        let expanded = expand_ok(
            r#""/files/{id}""#,
            "async fn show(Path(id): Path<u32>, Model(body): Model<Draft>) {}",
        );

        assert!(expanded.contains("pub fn url (p0 : u32) -> :: std :: string :: String"));
        assert!(
            !expanded.contains("pub fn url (p0 : u32 , body"),
            "a link has no body to send"
        );
    }

    #[test]
    fn a_tuple_is_a_parameter_for_each_of_its_elements() {
        let expanded = expand_ok(
            r#""/teams/{team}/players/{id}""#,
            "async fn player(Path((team, id)): Path<(u32, String)>) {}",
        );

        assert!(!expanded.contains("compile_error"), "{expanded}");
        assert!(
            expanded.contains("pub fn url (p0 : u32 , p1 : String)"),
            "{expanded}"
        );
    }

    #[test]
    fn a_tuple_too_short_for_the_path_is_refused() {
        let expanded = expand_ok(
            r#""/teams/{team}/players/{id}""#,
            "async fn player(Path((team,)): Path<(u32,)>) {}",
        );

        assert!(expanded.contains("compile_error"));
    }

    /// The link is the URL plus what marks the page being read, so it is built
    /// from the same `url` rather than from a second copy of the path.
    #[test]
    fn generates_a_link_from_that_same_url() {
        let expanded = expand_ok(
            r#""/docs/{page}""#,
            "async fn show(Path(p): Path<String>) {}",
        );

        assert!(
            expanded.contains("pub fn link (p0 : String) -> :: exos :: attributes :: Link"),
            "{expanded}"
        );
        assert!(expanded.contains("Link :: to (url (p0))"), "{expanded}");
    }

    /// A list declares once that it keeps its query, so no link to it can
    /// forget to.
    #[test]
    fn a_sticky_route_links_with_its_query_kept() {
        let sticky = expand_ok(r#""/files", sticky_query"#, "async fn files() {}");
        let plain = expand_ok(r#""/files""#, "async fn files() {}");

        assert!(
            sticky.contains("Link :: to (url ()) . sticky_query ()"),
            "{sticky}"
        );
        assert!(!plain.contains(". sticky_query ()"), "{plain}");
    }

    #[test]
    fn refuses_a_flag_it_does_not_know() {
        assert!(expand_ok(r#""/files", sticky"#, "async fn files() {}").contains("compile_error"));
    }

    /// Which encoder a parameter is written with, since the two differ only in
    /// what they do with a `/` and the wrong one is invisible until a value
    /// carries one. What each of them then writes is [`exos::url::segment`]'s own
    /// business and is tested where it lives.
    #[test]
    fn a_wildcard_is_written_as_a_path_and_everything_else_as_a_segment() {
        let segment = expand_ok(r#""/files/{id}""#, "async fn show(Path(id): Path<u32>) {}");
        let wildcard = expand_ok(
            r#""/files/{*rest}""#,
            "async fn under(Path(rest): Path<String>) {}",
        );

        assert!(
            segment.contains("exos :: url :: segment (& p0)"),
            "{segment}"
        );
        assert!(
            wildcard.contains("exos :: url :: segments (& p0)"),
            "{wildcard}"
        );
    }

    /// One place decides what a route's URL is. Prefixing in both would put the
    /// application's base on twice the moment it stopped being empty.
    #[test]
    fn the_caller_asks_for_the_url_rather_than_building_a_second_one() {
        let expanded = expand_ok(r#""/files/{id}""#, "async fn show(Path(id): Path<u32>) {}");

        assert!(
            expanded.contains("call (\"get\" , & url (p0)"),
            "{expanded}"
        );
        assert_eq!(
            expanded.matches("format !").count(),
            1,
            "the path template is written out once"
        );
    }

    /// A handler naming either body extractor gets the same typed caller, so
    /// moving one to `Model<T>` is not a change to its call sites.
    #[test]
    fn either_body_extractor_becomes_the_payload() {
        for extractor in ["Json", "Model"] {
            let handler = format!("async fn save({extractor}(body): {extractor}<Draft>) {{}}");
            let expanded = expand_ok(r#""/drafts""#, &handler);

            assert!(
                expanded.contains("IntoPayload < Draft >"),
                "{extractor}: {expanded}"
            );
        }
    }

    #[test]
    fn rejects_a_path_that_does_not_start_with_a_slash() {
        assert!(expand_ok(r#""files""#, "async fn files() {}").contains("compile_error"));
    }

    #[test]
    fn refuses_when_the_signature_does_not_account_for_a_path_parameter() {
        let expanded = expand_ok(r#""/files/{id}""#, "async fn show() {}");
        assert!(expanded.contains("compile_error"));
    }

    #[test]
    fn a_static_path_needs_no_arguments() {
        assert_eq!(parts("/files"), (String::from("/files"), 0));
    }

    #[test]
    fn each_parameter_becomes_a_placeholder() {
        assert_eq!(
            parts("/files/{id}/favorite"),
            (String::from("/files/{}/favorite"), 1)
        );
        assert_eq!(parts("/a/{x}/b/{y}"), (String::from("/a/{}/b/{}"), 2));
    }

    #[test]
    fn the_root_path_survives() {
        assert_eq!(parts("/"), (String::from("/"), 0));
    }
}

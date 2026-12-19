//! Building bigger expressions out of smaller ones.
//!
//! `!` is overloadable, so `!gone.get()` reads naturally. `==` and `&&` are
//! not, because [`PartialEq::eq`] must return a real `bool`, hence
//! [`Js::eq`](Js::eq) and [`Js::and`]. That is the one place this API is
//! uglier than the language it mimics, and there is no way around it.

use core::ops::Not;

use crate::js::{IntoJs, Js};

/// Serializable values become JSON literals.
macro_rules! literal {
    ($($type:ty),* $(,)?) => {
        $(
            impl IntoJs<$type> for $type {
                fn into_js(self) -> Js<$type> {
                    Js::raw(
                        serde_json::to_string(&self)
                            .unwrap_or_else(|_| String::from("null")),
                    )
                }
            }
        )*
    };
}

literal!(bool, f32, f64, i8, i16, i32, i64, String, u8, u16, u32, u64);

impl IntoJs<String> for &str {
    fn into_js(self) -> Js<String> {
        Js::raw(crate::js::quote_js(self))
    }
}

impl<T: serde::Serialize> IntoJs<Self> for Vec<T> {
    fn into_js(self) -> Js<Self> {
        Js::raw(serde_json::to_string(&self).unwrap_or_else(|_| String::from("[]")))
    }
}

impl<T: ?Sized> Js<T> {
    /// Joins this to `other` as text.
    ///
    /// On every expression rather than on [`Js<String>`] alone, because the
    /// piece that needs joining is usually the one that is not a string: "3
    /// selected" is a count and a word, and `aria-activedescendant` is a prefix
    /// and an index.
    ///
    /// A template literal rather than `+`, since `+` over two numbers adds them
    /// and this has no way to know whether either side is one.
    pub fn concat<U>(self, other: impl IntoJs<U>) -> Js<String> {
        Js::raw(format!(
            "`${{{}}}${{{}}}`",
            self.source,
            other.into_js().source()
        ))
    }
}

impl Js<bool> {
    /// `a && b`.
    pub fn and(self, other: impl IntoJs<bool>) -> Self {
        Self::raw(format!(
            "{} && {}",
            self.grouped(),
            other.into_js().grouped()
        ))
    }

    /// `a || b`.
    pub fn or(self, other: impl IntoJs<bool>) -> Self {
        Self::raw(format!(
            "{} || {}",
            self.grouped(),
            other.into_js().grouped()
        ))
    }

    /// `!a`, also available as the `!` operator.
    ///
    /// Both exist because the method chains and the operator reads better on
    /// its own.
    #[expect(
        clippy::should_implement_trait,
        reason = "Not is implemented too; the method form is what chains"
    )]
    pub fn not(self) -> Self {
        Self::raw(format!("!{}", self.grouped()))
    }
}

impl Not for Js<bool> {
    type Output = Self;

    fn not(self) -> Self {
        Self::not(self)
    }
}

/// Equality, for the types that compare sensibly in JavaScript.
macro_rules! comparable {
    ($($type:ty),* $(,)?) => {
        $(
            impl Js<$type> {
                /// `===`, because `==` cannot be overloaded to return a
                /// [`Js<bool>`].
                pub fn eq(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!(
                        "{} === {}",
                        self.grouped(),
                        other.into_js().grouped()
                    ))
                }

                /// `!==`.
                pub fn ne(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!(
                        "{} !== {}",
                        self.grouped(),
                        other.into_js().grouped()
                    ))
                }
            }
        )*
    };
}

comparable!(String, bool, f64, i32, u32);

/// Ordering and arithmetic, for the number-ish types.
macro_rules! numeric {
    ($($type:ty),* $(,)?) => {
        $(
            impl Js<$type> {
                /// `a > b`.
                pub fn gt(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!("{} > {}", self.grouped(), other.into_js().grouped()))
                }

                /// `a < b`.
                pub fn lt(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!("{} < {}", self.grouped(), other.into_js().grouped()))
                }

                /// `a >= b`.
                pub fn ge(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!("{} >= {}", self.grouped(), other.into_js().grouped()))
                }

                /// `a <= b`.
                pub fn le(self, other: impl IntoJs<$type>) -> Js<bool> {
                    Js::raw(format!("{} <= {}", self.grouped(), other.into_js().grouped()))
                }

                /// `a + b`.
                pub fn plus(self, other: impl IntoJs<$type>) -> Self {
                    Self::raw(format!("{} + {}", self.grouped(), other.into_js().grouped()))
                }

                /// `a - b`.
                pub fn minus(self, other: impl IntoJs<$type>) -> Self {
                    Self::raw(format!("{} - {}", self.grouped(), other.into_js().grouped()))
                }
            }
        )*
    };
}

numeric!(f64, i32, u32);

impl Js<i32> {
    /// Seconds written the way a game clock shows them, `m:ss`, minutes not
    /// rolling over into hours, and `-` in front of a negative count.
    ///
    /// ```
    /// # use exos::Js;
    /// assert_eq!(Js::<i32>::raw("remaining").to_clock().source(), "clock(remaining)");
    /// ```
    pub fn to_clock(self) -> Js<String> {
        Js::raw(format!("clock({})", self.source()))
    }

    /// `a / b`, cut towards zero as Rust cuts an integer division, where
    /// JavaScript would hand back a fraction.
    ///
    /// ```
    /// # use exos::Js;
    /// assert_eq!(Js::<i32>::raw("s").divided_by(60).source(), "Math.trunc(s / 60)");
    /// ```
    pub fn divided_by(self, other: impl IntoJs<i32>) -> Self {
        Self::raw(format!(
            "Math.trunc({} / {})",
            self.grouped(),
            other.into_js().grouped()
        ))
    }

    /// `a % b`, with the sign of `a` as in Rust.
    ///
    /// ```
    /// # use exos::Js;
    /// assert_eq!(Js::<i32>::raw("s").remainder(60).source(), "s % 60");
    /// ```
    pub fn remainder(self, other: impl IntoJs<i32>) -> Self {
        Self::raw(format!(
            "{} % {}",
            self.grouped(),
            other.into_js().grouped()
        ))
    }

    /// The number with zeros in front up to `width` digits, as the seconds
    /// of a clock are written: `05`. The zeros go in front of a minus sign
    /// too, `0-5`, so this is for a number that is never negative.
    ///
    /// ```
    /// # use exos::Js;
    /// assert_eq!(Js::<i32>::raw("s").to_padded(2).source(), "String(s).padStart(2, \"0\")");
    /// ```
    pub fn to_padded(self, width: u32) -> Js<String> {
        Js::raw(format!(
            "String({}).padStart({width}, \"0\")",
            self.grouped()
        ))
    }
}

impl Js<String> {
    /// Whether the string is empty.
    pub fn is_empty(self) -> Js<bool> {
        Js::raw(format!("{}.length === 0", self.grouped()))
    }

    /// The length in UTF-16 code units, which is what JavaScript counts.
    pub fn len(self) -> Js<u32> {
        Js::raw(format!("{}.length", self.grouped()))
    }

    /// Whether the string contains `needle`.
    ///
    /// The bound is `IntoJs<String>` rather than `IntoJs<Self>`, which is the
    /// same thing every other combinator takes and reads oddly only here: a
    /// needle is a string, and `Self` at this point is already `Js<String>`, so
    /// asking for `IntoJs<Self>` asks for an expression yielding an expression
    /// and nothing implements it.
    pub fn contains(self, needle: impl IntoJs<String>) -> Js<bool> {
        Js::raw(format!(
            "{}.includes({})",
            self.grouped(),
            needle.into_js().source()
        ))
    }

    /// The string in lower case, for comparing two of them as a reader would.
    pub fn to_lowercase(self) -> Self {
        Self::raw(format!("{}.toLowerCase()", self.grouped()))
    }

    /// The string without leading or trailing whitespace.
    pub fn trim(self) -> Self {
        Self::raw(format!("{}.trim()", self.grouped()))
    }
}

impl<T> Js<Vec<T>> {
    /// How many items there are.
    pub fn len(self) -> Js<u32> {
        Js::raw(format!("{}.length", self.grouped()))
    }

    /// Whether the collection is empty.
    pub fn is_empty(self) -> Js<bool> {
        Js::raw(format!("{}.length === 0", self.grouped()))
    }

    /// Whether it holds anything, which reads better than negating
    /// [`is_empty`](Self::is_empty) at a call site.
    pub fn any(self) -> Js<bool> {
        Js::raw(format!("{}.length > 0", self.grouped()))
    }

    /// Whether `value` is among the items.
    pub fn contains(self, value: impl IntoJs<T>) -> Js<bool> {
        Js::raw(format!(
            "{}.includes({})",
            self.grouped(),
            value.into_js().source()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_and_expressions_compose() {
        let count = Js::<u32>::raw("$.n");
        assert_eq!(count.gt(0_u32).source(), "$.n > 0");
    }

    #[test]
    fn grouping_preserves_what_the_call_says() {
        let a = Js::<bool>::raw("$.a");
        let b = Js::<bool>::raw("$.b");
        let c = Js::<bool>::raw("$.c");

        // Ungrouped this would read `$.a && $.b || $.c`, which parses
        // differently from the way the Rust reads.
        assert_eq!(a.and(b).or(c).source(), "($.a && $.b) || $.c");
    }

    /// A needle is usually another signal, which is what a list filtered by a
    /// search box is made of. Taking `IntoJs<Self>` made this reachable by
    /// nothing at all.
    #[test]
    fn a_string_contains_a_literal_or_another_expression() {
        let title = Js::<String>::raw("$.title");
        let query = Js::<String>::raw("$.query");

        assert_eq!(
            title.clone().contains(query).source(),
            "$.title.includes($.query)"
        );

        assert_eq!(
            title.contains("rust").source(),
            r#"$.title.includes("rust")"#
        );
    }

    /// A search box matches what somebody meant, not the capitalisation they
    /// happened to type, so both sides fold.
    #[test]
    fn a_string_folds_its_case() {
        let title = Js::<String>::raw("$.title");
        let query = Js::<String>::raw("$.query");

        assert_eq!(
            title.to_lowercase().contains(query.to_lowercase()).source(),
            "($.title.toLowerCase()).includes($.query.toLowerCase())"
        );
    }

    /// The left side is usually a number, which is the whole reason this is not
    /// on `Js<String>`: `+` would add it to the next one instead of joining it.
    #[test]
    fn anything_joins_onto_anything_as_text() {
        let count = Js::<u32>::raw("$.picked.length");

        assert_eq!(
            count.clone().concat(" selected").source(),
            "`${$.picked.length}${\" selected\"}`"
        );

        assert_eq!(
            count.plus(1_u32).concat(2_u32).source(),
            "`${$.picked.length + 1}${2}`"
        );
    }

    #[test]
    fn not_is_available_as_an_operator() {
        assert_eq!((!Js::<bool>::raw("$.open")).source(), "!$.open");
    }

    #[test]
    fn strings_are_encoded_rather_than_pasted() {
        let name = Js::<String>::raw("$.name");

        assert_eq!(
            name.eq("o'brien\" or 1=1").source(),
            r#"$.name === ("o'brien\" or 1=1")"#
        );
    }
}

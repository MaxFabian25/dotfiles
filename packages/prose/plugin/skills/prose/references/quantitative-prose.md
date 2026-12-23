# Quantitative prose

Apply this branch when equations, quantities, units, numerical comparisons, or statistical claims
are present. Follow the authority and preservation rules before changing source notation, machine
syntax, identifiers, or governed labels.

Use the registered UK Analysis Function and ONS authorities in [source
provenance](source-manifest.md) for analytical prose, statistical language, and causal restraint.
Apply `AUTH-OSR-CODE-3` only to public communication of statistics, data, or wider analysis. Apply
`AUTH-NIST-SP330` only when United States federal scope controls.

## Equations and notation

- **Formula inclusion.** Include a formula only when it is new, uncommon, or essential to
  understanding or reproducing the analysis. Otherwise, name the standard method.
- **Mathematical and unit symbols.** Define each non-standard symbol when first used. Keep its meaning unchanged within the document. Use standard quantity, unit, and mathematical symbols when they exist, keeping every unit symbol unchanged in the plural and adding a full stop only when it ends the sentence.
- **Operators and variables.** Apply the selected mathematical or document convention. Otherwise,
  italicise algebraic variables. Keep operators, numerals, punctuation, unit symbols, and
  non-variable abbreviations upright.
- **Operator spacing.** Put spaces around binary operators. Put no space after a unary minus or
  between a base and its exponent or subscript. Use non-breaking spacing when the output must remain
  on one line and the host supports it.
- **Exponents and subscripts.** Render exponents and subscripts with host-supported formatting. Do
  not use a caret in reader-facing notation unless a governed or exact syntax requires it.
- **Expressions and equations.** Keep a short expression or equation inline. Put it on its own line
  when an awkward line break or its complexity would obstruct reading. Use words when notation would make the sentence ambiguous,
  ungrammatical, or difficult to read.
- **Mathematical symbols.** Use the host-supported character, entity, or mathematical rendering for each
  symbol rather than substituting a lookalike keyboard character, and verify the rendered symbol and
  its accessible reading.
- **Equation context.** Place each displayed equation in a sentence or introduce it with a complete sentence. Define its variables in nearby prose. Give a text explanation when notation alone does not convey its purpose.
- **Formula punctuation.** Treat an inline or displayed formula as part of its sentence. Put sentence
  punctuation after the formula when the sentence requires it. Keep punctuation inside mathematical
  notation only when it belongs to that notation.

## Comparisons and statistical claims

- **Numerical precision.** For reader-facing output, display no more precision than the source data and the reader's decision require. Use the same decimal precision for comparable values in one column. Keep enough precision in calculations to avoid rounding error. Disclose material rounding when displayed components no longer sum to the displayed total.
- **Percentages and percentage points.** Use *percentage points* for the arithmetic difference between two percentages. Use *per cent* or `%` for a change relative to the starting value. State the starting value when the distinction might not be clear.
- **Changes and multiples.** Use *from A to B* for endpoints, *by Δ* for the amount changed, and
  *to B* for the ending level. Express a multiple as *B was X times A* or *increased to X times A*.
- **Quantity comparisons.** In running prose, use *more than*, *less than*, or *fewer than*. Reserve
  *over* and *under* for non-quantity meanings. Use inequality symbols only in formal notation.
- **Figure status.** When a figure is not an actual value, label it with its status. Examples include
  *estimate*, *forecast*, *assumption*, *target*, *provisional*, and *illustrative*. Put the label
  next to the figure or series.
- **Complete comparisons.** In each quantitative comparison, identify the measure, comparator or baseline, and the period when time bounds the values. Compare like with like. If definitions, scope, or methods differ, state the difference before you draw a conclusion.
- **Causal language.** Use a causal verb only when the evidence supports a causal claim. Otherwise, describe the association, difference, sequence, or prediction that the evidence establishes.
- **Currency.** Identify the currency whenever a monetary amount could be mistaken for another
  currency. In English prose, put a currency symbol directly before the numeral. In Danish prose,
  follow the locale form, with the amount first and a space before the symbol or abbreviation, as
  in `100 kr.` When several currencies appear in one context, identify each amount with its
  three-letter ISO 4217 currency code, written before the amount with a space, as in `USD 120`.
- **Statistical significance.** In a statistical context, reserve *significant* for the phrase *statistically significant*.
- **Robustness claims.** Use *robust* for a statistical estimate, test, or analysis only when a
  named test or sensitivity analysis supports the term. State that support in the passage or a
  cited display. Otherwise, state the tested property.
- **Reader-facing output over process.** Remove analysis process and query strategy under
  [Remove wording that carries no content](reader-core.md#remove-wording-that-carries-no-content),
  and record queries and checks in the separate record it names. Keep chart-choice rationale and
  invented numeric or qualitative confidence ratings out of stakeholder-facing prose, titles, and
  captions. Never reinterpret retrieval or classifier scores as analytical confidence.
- **Diagnostic decomposition.** When explaining why a metric moved, separate composition or
  mix-shift effects from within-segment change, inspect the numerator and denominator separately for
  rates, distinguish offered demand from admitted work, and partition totals into mutually exclusive
  additive buckets with an explicit residual.

## Quantities and units

- **Precise quantities.** Write a precise or negative quantity as a numeral, including values below
  10. A precise quantity is a value with a unit of measurement, a sum of money, a percentage,
  ratio, or rate, or a statistic. Treat a duration or age in calendar units, such as days or years,
  as a count unless a selected convention treats it as a quantity. [Number
  forms](number-forms.md#number-words-and-ordinals) owns plain counts.
- **Unit symbols and numerals.** In running prose, use a unit symbol only with a numeral. Spell out
  a unit named without a value.
- **When to spell out.** In non-APA user documentation, spell out an unfamiliar unit of measure on
  first occurrence. Give its unit symbol or abbreviation in parentheses. Repeat it in new sections
  and chapters when its unit symbol or abbreviation is obscure to readers.
- Spell out non-SI units of measure in text, except temperatures, which follow
  [Number forms](number-forms.md#units-and-rates), unless a higher authority requires another form.
  Unit symbols or abbreviations may appear in tables and technical specifications.
- **Unit names, symbols, and prefixes.** Follow the standard capitalisation and form of every unit
  name, unit symbol, and abbreviation, using either unit symbols or spelled-out unit names
  consistently within an expression without mixing them. Join a prefix name to a unit name and a
  prefix symbol to a unit symbol. Use only standard unit symbols and abbreviations. When a
  spelled-out unit of measure forms a compound adjective, follow the selected language's hyphenation
  rules.

Complete this branch when every formula and non-standard symbol is introduced and defined, every
comparison names its measure, baseline, precision, and period when time bounds the values (with
non-actual figures labelled by status), causal, *significant*, and *robust* claims match their
statistical evidence, and quantities, currencies, and units use standard symbols and spacing.

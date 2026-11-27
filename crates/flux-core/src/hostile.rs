//! Hostile input for the parsers' tests (the Flux Hardening Plan, Layer 8).
//!
//! Flux reads a lot that someone else wrote: calendar feeds, RSS, mail headers,
//! page text and addresses, browser profiles, filter lists, what a phone or
//! another app sends over a socket. The release build aborts on a panic, so a
//! parser that panics on one odd input takes the browser down, and one that
//! loops takes a thread with it. Both audits found exactly those bugs, each in
//! a parser whose tests only ever fed it well-formed input.
//!
//! This is the other kind of input. From a few real samples it makes a few
//! hundred damaged ones, the ways an attacker (or a broken server) damages
//! them: cut short, spliced, repeated, numbers at their limits, text in other
//! scripts, control characters, random bytes. [`survives`] runs a parser over
//! all of them and fails if it panics or doesn't come back in time.
//!
//! It is deterministic: the same samples give the same inputs on every run, so
//! a failure names an input that fails again. It is not a fuzzer and doesn't
//! replace one (no coverage feedback); it is the check that runs on every
//! `cargo test` and catches the slice-on-a-byte-index and the unbounded loop.
//! `scripts/hostile-soak.mjs` runs the same tests with far more inputs from a
//! fresh seed, for a nightly run on a machine with time to spare.
//!
//! Std only, and used from other crates' tests by path, so keep it that way.

// Each crate that includes this uses a different part of it.
#![allow(dead_code)]

use std::sync::mpsc;
use std::time::Duration;

/// How long one call may take. Generous: a parser that needs this long on a
/// few kilobytes is already a problem on the UI thread.
const PER_INPUT: Duration = Duration::from_secs(4);

/// xorshift64*: small, fast, and the same everywhere.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    /// A number below `n` (0 when `n` is 0).
    pub fn below(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next() % n as u64) as usize
        }
    }
    pub fn pick<'a, T>(&mut self, from: &'a [T]) -> &'a T {
        &from[self.below(from.len())]
    }
}

/// Text that trips careless slicing and counting: multi-byte characters of
/// each width, combining marks, direction overrides, the separators JavaScript
/// treats as line ends, NUL and other controls.
const ODD_TEXT: &[&str] = &[
    "é",
    "ß",
    "日本語",
    "한국어",
    "العربية",
    "🧅",
    "👩‍💻",
    "e\u{301}",
    "\u{202e}",
    "\u{200b}",
    "\u{2028}",
    "\u{2029}",
    "\u{feff}",
    "\0",
    "\u{7f}",
    "\r",
    "\n",
    "\r\n",
    "\t",
    "\u{1b}[0m",
    "%00",
    "%E2%80%AE",
    "&#x0;",
    "&amp;",
    "\\",
    "\"",
    "'",
    "<",
    ">",
    "]]>",
    "<!--",
    "-->",
    "=?",
    "?=",
    "::",
    "//",
    "..",
    "@",
    "#",
];

/// Numbers at the edges, as text: where arithmetic overflows or divides by zero.
const ODD_NUMBERS: &[&str] = &[
    "0",
    "-0",
    "-1",
    "1",
    "255",
    "256",
    "65535",
    "65536",
    "2147483647",
    "2147483648",
    "-2147483648",
    "4294967295",
    "4294967296",
    "9223372036854775807",
    "9223372036854775808",
    "-9223372036854775808",
    "18446744073709551615",
    "2635249153387078802",
    "99999999999999999999999999999999",
    "1e400",
    "NaN",
    "0x7fffffff",
    "00000000000000000000001",
];

/// The largest index at or below `at` that is a character boundary of `s`.
fn boundary(s: &str, at: usize) -> usize {
    let mut i = at.min(s.len());
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// One damaged copy of `sample`.
fn damage(sample: &str, others: &[&str], rng: &mut Rng) -> String {
    let at = boundary(sample, rng.below(sample.len() + 1));
    let (head, tail) = sample.split_at(at);
    match rng.below(12) {
        // Cut short, as a dropped connection leaves it.
        0 => head.to_string(),
        1 => tail.to_string(),
        // Odd text dropped in the middle.
        2 | 3 => format!("{head}{}{tail}", rng.pick(ODD_TEXT)),
        // A number replaced by one at its limits.
        4 | 5 => {
            let digits = tail
                .char_indices()
                .find(|(_, c)| c.is_ascii_digit())
                .map(|(i, _)| i);
            match digits {
                Some(start) => {
                    let rest = &tail[start..];
                    let end = rest
                        .find(|c: char| !c.is_ascii_digit())
                        .unwrap_or(rest.len());
                    format!(
                        "{head}{}{}{}",
                        &tail[..start],
                        rng.pick(ODD_NUMBERS),
                        &rest[end..]
                    )
                }
                None => format!("{head}{}{tail}", rng.pick(ODD_NUMBERS)),
            }
        }
        // A piece repeated many times: nesting, long runs, quadratic loops.
        6 => {
            let end = boundary(tail, rng.below(tail.len().min(40) + 1));
            let piece = &tail[..end];
            let times = [2, 17, 400, 3000][rng.below(4)];
            format!("{head}{}{}", piece.repeat(times), &tail[end..])
        }
        // Two samples spliced.
        7 => {
            let other = rng.pick(others);
            let cut = boundary(other, rng.below(other.len() + 1));
            format!("{head}{}", &other[cut..])
        }
        // A piece removed.
        8 => {
            let end = boundary(tail, rng.below(tail.len() + 1));
            format!("{head}{}", &tail[end..])
        }
        // Case changed: parsers that search a lowercased copy and slice the original.
        9 => format!("{}{}", head.to_uppercase(), tail.to_lowercase()),
        // Random bytes, read as text the way a lossy decode would.
        10 => {
            let len = rng.below(200);
            let bytes: Vec<u8> = (0..len).map(|_| rng.next() as u8).collect();
            format!("{head}{}{tail}", String::from_utf8_lossy(&bytes))
        }
        // One character, very many times.
        _ => {
            let c = rng.pick(ODD_TEXT);
            format!("{head}{}{tail}", c.repeat(2000))
        }
    }
}

/// Every number in `sample` (its first 16) replaced, one at a time, by each of
/// [`ODD_NUMBERS`]. Chance alone rarely puts the one fatal value in the one
/// field that matters (`INTERVAL=2635249153387078802` hung the calendar), so
/// these are made for certain.
fn odd_numbers_in(sample: &str, out: &mut Vec<String>) {
    let mut runs = Vec::new();
    let mut start = None;
    for (i, c) in sample.char_indices() {
        match (c.is_ascii_digit(), start) {
            (true, None) => start = Some(i),
            (false, Some(from)) => {
                runs.push((from, i));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(from) = start {
        runs.push((from, sample.len()));
    }
    for (from, to) in runs.into_iter().take(16) {
        for number in ODD_NUMBERS {
            out.push(format!("{}{number}{}", &sample[..from], &sample[to..]));
        }
    }
}

/// Hostile inputs made from `samples`: the samples themselves, the standing
/// awkward cases, each number in each sample at its limits, then `random`
/// damaged copies, some damaged more than once.
pub fn inputs(samples: &[&str], random: usize) -> Vec<String> {
    inputs_seeded(samples, random, 0x5EED_F10C_5EED_F10C)
}

/// [`inputs`] with the random part drawn from `seed`.
pub fn inputs_seeded(samples: &[&str], random: usize, seed: u64) -> Vec<String> {
    let mut out: Vec<String> = samples.iter().map(|s| s.to_string()).collect();
    out.push(String::new());
    out.extend(ODD_TEXT.iter().map(|s| s.to_string()));
    out.extend(ODD_NUMBERS.iter().map(|s| s.to_string()));
    for sample in samples {
        odd_numbers_in(sample, &mut out);
    }
    let mut rng = Rng::new(seed ^ samples.len() as u64);
    for _ in 0..random {
        let mut text = damage(rng.pick(samples), samples, &mut rng);
        for _ in 0..rng.below(3) {
            text = damage(&text, samples, &mut rng);
        }
        out.push(text);
    }
    out
}

/// Damaged inputs per parser on an ordinary `cargo test`.
const ROUNDS: usize = 400;

/// How many damaged inputs to make, and from which seed. An ordinary run is
/// [`ROUNDS`] from a fixed seed. The long run (scripts/hostile-soak.mjs, meant
/// for a machine with time to spare) sets `FLUX_HOSTILE_ROUNDS` to many more and
/// `FLUX_HOSTILE_SEED` to a new number each time, so every night tries inputs no
/// run has tried before.
fn soak() -> (usize, u64) {
    let number = |name: &str| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
    };
    (
        number("FLUX_HOSTILE_ROUNDS").map_or(ROUNDS, |n| n.min(5_000_000) as usize),
        number("FLUX_HOSTILE_SEED").unwrap_or(0x5EED_F10C_5EED_F10C),
    )
}

/// Run `parser` over [`inputs`] made from `samples`. Fails, naming the input,
/// if it panics on one or takes longer than a few seconds over one.
///
/// The parser runs on a thread of its own, so a loop that never ends fails the
/// test instead of hanging it.
pub fn survives(what: &str, samples: &[&str], parser: fn(&str)) {
    let (rounds, seed) = soak();
    let all = inputs_seeded(samples, rounds, seed);
    // A long run's failure has to be found again: say which run it was.
    let what = &if rounds == ROUNDS {
        what.to_string()
    } else {
        format!("{what} (FLUX_HOSTILE_ROUNDS={rounds} FLUX_HOSTILE_SEED={seed})")
    };
    let (done, progress) = mpsc::channel::<usize>();
    let worker = {
        let all = all.clone();
        std::thread::spawn(move || {
            for (i, input) in all.iter().enumerate() {
                parser(input);
                if done.send(i).is_err() {
                    return;
                }
            }
        })
    };
    for (i, input) in all.iter().enumerate() {
        match progress.recv_timeout(PER_INPUT) {
            Ok(_) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => panic!(
                "{what}: no answer within {PER_INPUT:?} for input #{i}: {:?}",
                shorten(input)
            ),
            // The worker ended early: it panicked on this input.
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let _ = worker.join();
                panic!("{what}: panicked on input #{i}: {:?}", shorten(input));
            }
        }
    }
    worker.join().expect("the parser's thread");
}

/// The start of an input, for a failure message.
fn shorten(input: &str) -> String {
    if input.len() <= 300 {
        return input.to_string();
    }
    format!(
        "{}… ({} bytes)",
        &input[..boundary(input, 300)],
        input.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_samples_give_the_same_inputs() {
        let a = inputs(
            &["BEGIN:VEVENT\nINTERVAL=2\nEND:VEVENT", "日本語 text 42"],
            300,
        );
        let b = inputs(
            &["BEGIN:VEVENT\nINTERVAL=2\nEND:VEVENT", "日本語 text 42"],
            300,
        );
        assert_eq!(a, b);
        // The fatal value lands in the field that matters, for certain.
        assert!(a
            .iter()
            .any(|s| s.contains("INTERVAL=2635249153387078802\nEND")));
        // Varied: cut, grown, and with numbers at their limits among them.
        assert!(a.iter().any(|s| s.len() > 2000));
        assert!(a.iter().any(|s| s.contains("9223372036854775807")));
        assert!(a.iter().any(|s| s.contains('\u{202e}')));
    }

    #[test]
    fn a_panic_is_caught_and_names_its_input() {
        let caught = std::panic::catch_unwind(|| {
            survives("slicer", &["héllo wörld"], |s| {
                // The classic: a byte index that isn't a character boundary.
                if s.len() > 2 {
                    let _ = &s[..2];
                }
            });
        });
        let message = caught
            .expect_err("slicing at a fixed byte index must be caught")
            .downcast_ref::<String>()
            .cloned()
            .unwrap_or_default();
        assert!(message.contains("slicer: panicked on input #"), "{message}");
    }
}

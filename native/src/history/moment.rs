//! Times as the history writes them: `2026-12-25T08:30:00.5Z`.

/// Go refuses years with more than four digits.
const FIRST: i64 = -62_135_596_800;
const LAST: i64 = 253_402_300_799;

pub fn write(seconds: i64, nanos: u32) -> String {
    let seconds = seconds.clamp(FIRST, LAST);
    let (days, rest) = (seconds.div_euclid(86_400), seconds.rem_euclid(86_400));
    // Years start in March here, so that the leap day is the last one.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day = shifted.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let of_year = day - (365 * year + year / 4 - year / 100);
    let month = (5 * of_year + 2) / 153;
    let date = of_year - (153 * month + 2) / 5 + 1;
    let (month, next) = if month < 10 { (month + 3, 0) } else { (month - 9, 1) };
    let mut text = format!(
        "{:04}-{month:02}-{date:02}T{:02}:{:02}:{:02}",
        year + era * 400 + next,
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    );
    if nanos > 0 {
        text.push_str(format!(".{nanos:09}").trim_end_matches('0'));
    }
    text.push('Z');
    text
}

pub fn read(text: &str) -> Option<(i64, u32)> {
    let number = |from: usize, to: usize| -> Option<i64> {
        let part = text.get(from..to)?;
        part.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| part.parse().ok())?
    };
    let (year, month, date) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    if !(1..=12).contains(&month) {
        return None;
    }
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let of_era = year.rem_euclid(400);
    let day = of_era * 365 + of_era / 4 - of_era / 100 + (153 * month + 2) / 5 + date - 1;
    let days = year.div_euclid(400) * 146_097 + day - 719_468;
    let rest = text.get(19..)?;
    let digits = rest
        .strip_prefix('.')
        .map_or(0, |part| part.bytes().take_while(u8::is_ascii_digit).count().min(9));
    let nanos = if digits > 0 {
        format!("{:0<9}", rest.get(1..=digits)?).parse().ok()?
    } else {
        0
    };
    let zone = rest.trim_start_matches(|letter: char| letter == '.' || letter.is_ascii_digit());
    let ahead = match zone.as_bytes() {
        b"Z" => 0,
        [sign @ (b'+' | b'-'), _, _, b':', _, _] => {
            let part = |from: usize| zone.get(from..from + 2)?.parse::<i64>().ok();
            let minutes = part(1)? * 60 + part(4)?;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return None,
    };
    Some((days * 86_400 + hour * 3600 + minute * 60 + second - ahead * 60, nanos))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_survive() {
        for (seconds, nanos, text) in [
            (0, 0, "1970-01-01T00:00:00Z"),
            (951_782_400, 5, "2000-02-29T00:00:00.000000005Z"),
            (1_798_187_400, 500_000_000, "2026-12-25T08:30:00.5Z"),
            (-1, 0, "1969-12-31T23:59:59Z"),
            (LAST, 0, "9999-12-31T23:59:59Z"),
        ] {
            assert_eq!(write(seconds, nanos), text);
            assert_eq!(read(text), Some((seconds, nanos)));
        }
        for day in (-200_000..200_000).step_by(37) {
            assert_eq!(read(&write(day * 86_400, 1)), Some((day * 86_400, 1)));
        }
        assert_eq!(read("2026-12-25T16:30:00.5+08:00"), Some((1_798_187_400, 500_000_000)));
        assert_eq!(write(i64::MAX, 0), "9999-12-31T23:59:59Z");
        for wrong in [
            "",
            "yesterday",
            "2026-13-01T00:00:00Z",
            "2026-12-25T08:30:00",
            "2026-12-25T08:30:00.5+8",
        ] {
            assert_eq!(read(wrong), None, "{wrong}");
        }
    }
}

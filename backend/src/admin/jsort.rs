//! `Array.prototype.sort` přesně jako V8 (`third_party/v8/builtins/array-sort.tq`, TimSort
//! s galopováním). Na přesném průběhu záleží tam, kde srovnávač projektu není konzistentní
//! (např. `operations/discounts`: dvě `null` hodnoty dávají vždy 1) — výsledek pak závisí
//! na tom, která dvojice se porovnává kdy. Pro krátká pole (< 64) to je běh + binární
//! vkládání (`cart::promo::js_sort`), pro delší celý TimSort.

const MIN_GALLOP: usize = 7;

struct St<'a, T, F: Fn(&T, &T) -> i32> {
    v: &'a mut Vec<T>,
    cmp: F,
    min_gallop: usize,
    runs: Vec<(usize, usize)>,
}

/// Seřadí `v` jako `v.sort(cmp)` ve V8 (srovnávač vrací záporné / 0 / kladné).
pub fn v8_sort<T: Clone, F: Fn(&T, &T) -> i32>(v: &mut Vec<T>, cmp: F) {
    let n = v.len();
    if n < 2 {
        return;
    }
    let mut st = St { v, cmp, min_gallop: MIN_GALLOP, runs: Vec::new() };
    let mut low = 0;
    let mut remaining = n;
    let min_run = min_run_length(n);
    while remaining != 0 {
        let mut cur = st.count_and_make_run(low, low + remaining);
        if cur < min_run {
            let forced = min_run.min(remaining);
            st.binary_insertion_sort(low, low + cur, low + forced);
            cur = forced;
        }
        st.runs.push((low, cur));
        st.merge_collapse();
        low += cur;
        remaining -= cur;
    }
    st.merge_force_collapse();
}

fn min_run_length(mut n: usize) -> usize {
    let mut r = 0;
    while n >= 64 {
        r |= n & 1;
        n >>= 1;
    }
    n + r
}

impl<T: Clone, F: Fn(&T, &T) -> i32> St<'_, T, F> {
    fn c(&self, a: &T, b: &T) -> i32 {
        (self.cmp)(a, b)
    }

    fn count_and_make_run(&mut self, low_arg: usize, high: usize) -> usize {
        let low = low_arg + 1;
        if low == high {
            return 1;
        }
        let mut run = 2;
        let desc = self.c(&self.v[low], &self.v[low - 1]) < 0;
        let mut prev = low;
        for idx in low + 1..high {
            let o = self.c(&self.v[idx], &self.v[prev]);
            if desc {
                if o >= 0 {
                    break;
                }
            } else if o < 0 {
                break;
            }
            prev = idx;
            run += 1;
        }
        if desc {
            self.v[low_arg..low_arg + run].reverse();
        }
        run
    }

    fn binary_insertion_sort(&mut self, low: usize, start_arg: usize, high: usize) {
        let mut start = if low == start_arg { start_arg + 1 } else { start_arg };
        while start < high {
            let pivot = self.v[start].clone();
            let (mut left, mut right) = (low, start);
            while left < right {
                let mid = left + ((right - left) >> 1);
                if self.c(&pivot, &self.v[mid]) < 0 {
                    right = mid;
                } else {
                    left = mid + 1;
                }
            }
            self.v[left..=start].rotate_right(1);
            start += 1;
        }
    }

    fn merge_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            let inv = |runs: &[(usize, usize)], n: usize| n < 2 || runs[n - 2].1 > runs[n - 1].1 + runs[n].1;
            if !inv(&self.runs, n + 1) || !inv(&self.runs, n) {
                if self.runs[n - 1].1 < self.runs[n + 1].1 {
                    n -= 1;
                }
                self.merge_at(n);
            } else if self.runs[n].1 <= self.runs[n + 1].1 {
                self.merge_at(n);
            } else {
                break;
            }
        }
    }

    fn merge_force_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if n > 0 && self.runs[n - 1].1 < self.runs[n + 1].1 {
                n -= 1;
            }
            self.merge_at(n);
        }
    }

    fn merge_at(&mut self, i: usize) {
        let (mut base_a, mut len_a) = self.runs[i];
        let (base_b, mut len_b) = self.runs[i + 1];
        self.runs[i].1 = len_a + len_b;
        self.runs.remove(i + 1);
        let key_right = self.v[base_b].clone();
        let k = gallop_right(&self.cmp, &self.v[..], &key_right, base_a, len_a, 0);
        base_a += k;
        len_a -= k;
        if len_a == 0 {
            return;
        }
        let key_left = self.v[base_a + len_a - 1].clone();
        len_b = gallop_left(&self.cmp, &self.v[..], &key_left, base_b, len_b, len_b - 1);
        if len_b == 0 {
            return;
        }
        if len_a <= len_b {
            self.merge_low(base_a, len_a, base_b, len_b);
        } else {
            self.merge_high(base_a, len_a, base_b, len_b);
        }
    }

    fn merge_low(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let tmp: Vec<T> = self.v[base_a..base_a + len_a].to_vec();
        let mut dest = base_a;
        let mut ct = 0usize;
        let mut cb = base_b;
        self.v[dest] = self.v[cb].clone();
        dest += 1;
        cb += 1;
        // 0 = hotovo, 1 = zbytek B + poslední z A
        let end: u8 = 'outer: {
            len_b -= 1;
            if len_b == 0 {
                break 'outer 0;
            }
            if len_a == 1 {
                break 'outer 1;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let mut wins_a = 0usize;
                let mut wins_b = 0usize;
                loop {
                    if self.c(&self.v[cb], &tmp[ct]) < 0 {
                        self.v[dest] = self.v[cb].clone();
                        dest += 1;
                        cb += 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 0 {
                            break 'outer 0;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    } else {
                        self.v[dest] = tmp[ct].clone();
                        dest += 1;
                        ct += 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 1 {
                            break 'outer 1;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP || wins_b >= MIN_GALLOP || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = self.v[cb].clone();
                    wins_a = gallop_right(&self.cmp, &tmp[..], &key, ct, len_a, 0);
                    if wins_a > 0 {
                        for j in 0..wins_a {
                            self.v[dest + j] = tmp[ct + j].clone();
                        }
                        dest += wins_a;
                        ct += wins_a;
                        len_a -= wins_a;
                        if len_a == 1 {
                            break 'outer 1;
                        }
                        if len_a == 0 {
                            break 'outer 0;
                        }
                    }
                    self.v[dest] = self.v[cb].clone();
                    dest += 1;
                    cb += 1;
                    len_b -= 1;
                    if len_b == 0 {
                        break 'outer 0;
                    }
                    let key = tmp[ct].clone();
                    wins_b = gallop_left(&self.cmp, &self.v[..], &key, cb, len_b, 0);
                    if wins_b > 0 {
                        for j in 0..wins_b {
                            self.v[dest + j] = self.v[cb + j].clone();
                        }
                        dest += wins_b;
                        cb += wins_b;
                        len_b -= wins_b;
                        if len_b == 0 {
                            break 'outer 0;
                        }
                    }
                    self.v[dest] = tmp[ct].clone();
                    dest += 1;
                    ct += 1;
                    len_a -= 1;
                    if len_a == 1 {
                        break 'outer 1;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if end == 0 {
            for j in 0..len_a {
                self.v[dest + j] = tmp[ct + j].clone();
            }
        } else {
            for j in 0..len_b {
                self.v[dest + j] = self.v[cb + j].clone();
            }
            self.v[dest + len_b] = tmp[ct].clone();
        }
    }

    fn merge_high(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let tmp: Vec<T> = self.v[base_b..base_b + len_b].to_vec();
        // Indexy mohou klesnout pod nulu jen o jedničku — počítá se se znaménkem.
        let mut dest = (base_b + len_b - 1) as isize;
        let mut ct = len_b as isize - 1;
        let mut ca = (base_a + len_a - 1) as isize;
        let at = |i: isize| i as usize;
        self.v[at(dest)] = self.v[at(ca)].clone();
        dest -= 1;
        ca -= 1;
        // 0 = hotovo, 1 = zbytek A + první z B
        let end: u8 = 'outer: {
            len_a -= 1;
            if len_a == 0 {
                break 'outer 0;
            }
            if len_b == 1 {
                break 'outer 1;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let mut wins_a = 0usize;
                let mut wins_b = 0usize;
                loop {
                    if self.c(&tmp[at(ct)], &self.v[at(ca)]) < 0 {
                        self.v[at(dest)] = self.v[at(ca)].clone();
                        dest -= 1;
                        ca -= 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 0 {
                            break 'outer 0;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    } else {
                        self.v[at(dest)] = tmp[at(ct)].clone();
                        dest -= 1;
                        ct -= 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 1 {
                            break 'outer 1;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP || wins_b >= MIN_GALLOP || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = tmp[at(ct)].clone();
                    let k = gallop_right(&self.cmp, &self.v[..], &key, base_a, len_a, len_a - 1);
                    wins_a = len_a - k;
                    if wins_a > 0 {
                        dest -= wins_a as isize;
                        ca -= wins_a as isize;
                        for j in (0..wins_a).rev() {
                            self.v[at(dest + 1) + j] = self.v[at(ca + 1) + j].clone();
                        }
                        len_a -= wins_a;
                        if len_a == 0 {
                            break 'outer 0;
                        }
                    }
                    self.v[at(dest)] = tmp[at(ct)].clone();
                    dest -= 1;
                    ct -= 1;
                    len_b -= 1;
                    if len_b == 1 {
                        break 'outer 1;
                    }
                    let key = self.v[at(ca)].clone();
                    let k = gallop_left(&self.cmp, &tmp[..], &key, 0, len_b, len_b - 1);
                    wins_b = len_b - k;
                    if wins_b > 0 {
                        dest -= wins_b as isize;
                        ct -= wins_b as isize;
                        for j in 0..wins_b {
                            self.v[at(dest + 1) + j] = tmp[at(ct + 1) + j].clone();
                        }
                        len_b -= wins_b;
                        if len_b == 1 {
                            break 'outer 1;
                        }
                        if len_b == 0 {
                            break 'outer 0;
                        }
                    }
                    self.v[at(dest)] = self.v[at(ca)].clone();
                    dest -= 1;
                    ca -= 1;
                    len_a -= 1;
                    if len_a == 0 {
                        break 'outer 0;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if end == 0 {
            if len_b > 0 {
                let from = dest - (len_b as isize - 1);
                for j in 0..len_b {
                    self.v[at(from) + j] = tmp[j].clone();
                }
            }
        } else {
            dest -= len_a as isize;
            ca -= len_a as isize;
            for j in (0..len_a).rev() {
                self.v[at(dest + 1) + j] = self.v[at(ca + 1) + j].clone();
            }
            self.v[at(dest)] = tmp[at(ct)].clone();
        }
    }
}

/// `GallopLeft`: první místo, kam `key` patří (a[m] < key … key <= a[m]).
fn gallop_left<T, F: Fn(&T, &T) -> i32>(cmp: &F, a: &[T], key: &T, base: usize, len: usize, hint: usize) -> usize {
    let mut last = 0usize;
    let mut ofs = 1usize;
    let (lo, hi);
    if cmp(&a[base + hint], key) < 0 {
        let max = len - hint;
        while ofs < max {
            if cmp(&a[base + hint + ofs], key) >= 0 {
                break;
            }
            last = ofs;
            ofs = (ofs << 1) + 1;
        }
        if ofs > max {
            ofs = max;
        }
        lo = last as isize + hint as isize;
        hi = ofs as isize + hint as isize;
    } else {
        let max = hint + 1;
        while ofs < max {
            if cmp(&a[base + hint - ofs], key) < 0 {
                break;
            }
            last = ofs;
            ofs = (ofs << 1) + 1;
        }
        if ofs > max {
            ofs = max;
        }
        lo = hint as isize - ofs as isize;
        hi = hint as isize - last as isize;
    }
    let (mut lo, mut hi) = (lo + 1, hi);
    while lo < hi {
        let m = lo + ((hi - lo) >> 1);
        if cmp(&a[base + m as usize], key) < 0 {
            lo = m + 1;
        } else {
            hi = m;
        }
    }
    hi as usize
}

/// `GallopRight`: poslední místo, kam `key` patří (a[m] <= key … key < a[m]).
fn gallop_right<T, F: Fn(&T, &T) -> i32>(cmp: &F, a: &[T], key: &T, base: usize, len: usize, hint: usize) -> usize {
    let mut last = 0usize;
    let mut ofs = 1usize;
    let (lo, hi);
    if cmp(key, &a[base + hint]) < 0 {
        let max = hint + 1;
        while ofs < max {
            if cmp(key, &a[base + hint - ofs]) >= 0 {
                break;
            }
            last = ofs;
            ofs = (ofs << 1) + 1;
        }
        if ofs > max {
            ofs = max;
        }
        lo = hint as isize - ofs as isize;
        hi = hint as isize - last as isize;
    } else {
        let max = len - hint;
        while ofs < max {
            if cmp(key, &a[base + hint + ofs]) < 0 {
                break;
            }
            last = ofs;
            ofs = (ofs << 1) + 1;
        }
        if ofs > max {
            ofs = max;
        }
        lo = last as isize + hint as isize;
        hi = ofs as isize + hint as isize;
    }
    let (mut lo, mut hi) = (lo + 1, hi);
    while lo < hi {
        let m = lo + ((hi - lo) >> 1);
        if cmp(key, &a[base + m as usize]) < 0 {
            hi = m;
        } else {
            lo = m + 1;
        }
    }
    hi as usize
}

#[cfg(test)]
mod tests {
    use super::v8_sort;

    /// Konzistentní srovnávač: výsledek = stabilní řazení.
    #[test]
    fn stabilni_jako_sort_by() {
        let mut seed = 12345u64;
        for n in [0usize, 1, 2, 5, 63, 64, 65, 100, 257, 1000, 3000] {
            let mut v: Vec<(u32, usize)> = (0..n)
                .map(|i| {
                    seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    (((seed >> 33) % 17) as u32, i)
                })
                .collect();
            let mut w = v.clone();
            w.sort_by(|a, b| a.0.cmp(&b.0));
            v8_sort(&mut v, |a, b| a.0 as i32 - b.0 as i32);
            assert_eq!(v, w, "n = {n}");
        }
    }
}

// Written from formulas in the NIST Digital Library of Mathematical Functions
// (https://dlmf.nist.gov), chapters 3, 5, 7 and 8. Equation numbers are beside
// the code. No other implementation was adapted.

const HALF_LOG_TWO_PI = 0.9189385332046728;
const EULER_GAMMA = 0.5772156649015329;
const ROUNDING = 2 ** -53;

/** From this argument on, eight terms of the asymptotic series reach rounding error. */
const ASYMPTOTIC_FROM = 10;

/** (zeta(k) - 1) / k for k = 2, 3, ... */
const LOG_GAMMA_TAYLOR = [
  0.3224670334241132, 0.0673523010531981, 0.020580808427784546, 0.007385551028673986,
  0.0028905103307415234, 0.001192753911703261, 0.0005096695247430425, 0.00022315475845357939,
  9.945751278180853e-5, 4.492623673813314e-5, 2.050721277567069e-5, 9.439488275268397e-6,
  4.374866789907488e-6, 2.039215753801366e-6, 9.55141213040742e-7, 4.492469198764566e-7,
  2.1207184805554665e-7, 1.0043224823968099e-7, 4.7698101693639804e-8, 2.2711094608943164e-8,
  1.0838659214896955e-8, 5.183475041970047e-9, 2.4836745438024785e-9, 1.1921401405860912e-9,
  5.731367241678862e-10, 2.7595228851242334e-10, 1.330476437424449e-10,
];

/** The Bernoulli numbers B2, B4, ..., B16. */
const BERNOULLI = [1 / 6, -1 / 30, 1 / 42, -1 / 30, 5 / 66, -691 / 2730, 7 / 6, -3617 / 510];
const STIRLING = BERNOULLI.map((b, i) => b / ((2 * i + 2) * (2 * i + 1)));
const DIGAMMA_ASYMPTOTIC = BERNOULLI.map((b, i) => b / (2 * i + 2));
const TETRAGAMMA_ASYMPTOTIC = BERNOULLI.map((b, i) => b * (2 * i + 3));

function polynomial(coefficients: number[], x: number): number {
  let sum = 0;
  for (let i = coefficients.length - 1; i >= 0; i--) sum = sum * x + coefficients[i];
  return sum;
}

/** ln Gamma(2 + z) for |z| <= 1/2: DLMF 5.7.3 with ln(1 + z) added to both sides. */
function logGammaNearTwo(z: number): number {
  return z * (1 - EULER_GAMMA + z * polynomial(LOG_GAMMA_TAYLOR, -z));
}

/** Natural log of the gamma function, for x >= 0. */
export function lgamma(x: number): number {
  if (!(x >= 0)) return NaN;
  if (x === 0 || x === Infinity) return Infinity;
  if (x < 0.5) return logGammaNearTwo(x) - Math.log(x) - Math.log1p(x);
  if (x < 1.5) return logGammaNearTwo(x - 1) - Math.log(x);
  if (x >= ASYMPTOTIC_FROM) {
    return x * (Math.log(x) - 1) - 0.5 * Math.log(x) + HALF_LOG_TWO_PI + stirlingRemainder(x);
  }
  let product = 1;
  let shifted = x;
  while (shifted > 2.5) {
    shifted -= 1;
    product *= shifted;
  }
  return logGammaNearTwo(shifted - 2) + Math.log(product);
}

/** ln Gamma(1 + z) for 0 <= z < 1, without the rounding of 1 + z when z is small. */
function logGammaOnePlus(z: number): number {
  return z < 0.5 ? logGammaNearTwo(z) - Math.log1p(z) : lgamma(1 + z);
}

/** ln Gamma(x) less its leading part (x - 1/2) ln x - x + ln(2 pi) / 2: DLMF 5.11.1. */
function stirlingRemainder(x: number): number {
  if (x >= ASYMPTOTIC_FROM) return polynomial(STIRLING, 1 / (x * x)) / x;
  return lgamma(x) - ((x - 0.5) * Math.log(x) - x + HALF_LOG_TWO_PI);
}

/** First derivative of `lgamma`, for x > 0. DLMF 5.5.2 and 5.11.2. */
export function digamma(x: number): number {
  if (!(x > 0)) return NaN;
  let sum = 0;
  while (x < ASYMPTOTIC_FROM) {
    sum -= 1 / x;
    x += 1;
  }
  const inverseSquare = 1 / (x * x);
  return sum + Math.log(x) - 0.5 / x - inverseSquare * polynomial(DIGAMMA_ASYMPTOTIC, inverseSquare);
}

/** Second derivative of `lgamma`, for x > 0. DLMF 5.15.5 and 5.15.8. */
export function trigamma(x: number): number {
  if (!(x > 0)) return NaN;
  let sum = 0;
  while (x < ASYMPTOTIC_FROM) {
    sum += 1 / (x * x);
    x += 1;
  }
  const inverse = 1 / x;
  const inverseSquare = inverse * inverse;
  return sum + inverse * (1 + inverse * 0.5 + inverseSquare * polynomial(BERNOULLI, inverseSquare));
}

/** Third derivative of `lgamma`, for x > 0: the derivative of the formulas in `trigamma`. */
function tetragamma(x: number): number {
  let sum = 0;
  while (x < ASYMPTOTIC_FROM) {
    sum -= 2 / (x * x * x);
    x += 1;
  }
  const inverseSquare = 1 / (x * x);
  return sum - inverseSquare * (1 + 1 / x + inverseSquare * polynomial(TETRAGAMMA_ASYMPTOTIC, inverseSquare));
}

/**
 * The x > 0 with trigamma(x) = y. Newton iteration of Smyth 2004, appendix
 * (doi:10.2202/1544-6115.1027), which falls steadily to the answer. The paper's
 * leading terms for extreme y are only good to 1e-7, so each has its next term here.
 */
export function inverseTrigamma(y: number): number {
  if (!(y >= 0)) return NaN;
  if (y === 0) return Infinity;
  if (y < 1e-7) return 1 / y + 0.5;
  if (y > 1e7) return 1 / Math.sqrt(y - Math.PI ** 2 / 6);
  let x = 0.5 + 1 / y;
  let step: number;
  do {
    const value = trigamma(x);
    step = (value * (1 - value / y)) / tetragamma(x);
    x += step;
  } while (-step > 1e-8 * x);
  return x;
}

/** The value of 1 / (1 - a1 / (1 - a2 / (1 - ...))), summed as a series: DLMF 3.10.13 to 3.10.15. */
function continuedFraction(coefficient: (k: number) => number): number {
  let sum = 1;
  let term = 1;
  let ratio = 0;
  for (let k = 1; Math.abs(term) > ROUNDING * Math.abs(sum); k++) {
    const scaled = coefficient(k) * (1 + ratio);
    ratio = scaled / (1 - scaled);
    term *= ratio;
    sum += term;
  }
  return sum;
}

/** centre * ln(1 + difference / centre) - difference, where `value` = centre + difference. */
function logDeviance(value: number, centre: number, difference: number): number {
  const relative = difference / centre;
  // Far below the centre, 1 + relative has lost the digits that `value` still has.
  const logRatio = relative < -0.5 ? Math.log(value / centre) : Math.log1p(relative);
  return centre * logRatio - difference;
}

/**
 * x^a y^b / B(a, b) with y = 1 - x, from Stirling's formula for each gamma
 * function. The large terms are cancelled by hand, so the exponent is small near
 * the peak and keeps its digits when a and b are large.
 */
function betaPower(x: number, y: number, a: number, b: number): number {
  const total = a + b;
  const difference = x * b - y * a;
  const exponent =
    logDeviance(x * total, a, difference) +
    logDeviance(y * total, b, -difference) +
    stirlingRemainder(total) - stirlingRemainder(a) - stirlingRemainder(b);
  return Math.sqrt(((a / total) * b) / (2 * Math.PI)) * Math.exp(exponent);
}

/** Below this b, 1 - I_y(b, a) can be too close to 0 to be taken as a difference. */
const SMALL_SHAPE = 0.03;

/**
 * The regularised incomplete beta function I_x(a, b), given both x and y = 1 - x
 * so that a caller who knows the smaller one exactly doesn't lose it.
 */
export function incompleteBetaPair(x: number, y: number, a: number, b: number): number {
  if (!(a > 0 && b > 0 && a < Infinity && b < Infinity && x >= 0 && y >= 0)) return NaN;
  if (x === 0) return 0;
  if (y === 0) return 1;
  // DLMF 8.17(v): the continued fraction converges fast on this side.
  if (x * (a + b + 2) < a + 1) return incompleteBetaFraction(x, y, a, b);
  if (b < SMALL_SHAPE) return incompleteBetaSmallShape(y, a, b);
  return 1 - incompleteBetaFraction(y, x, b, a);
}

/**
 * DLMF 8.17.22 and 8.17.23, taken two terms at a time (the even part of the
 * fraction). Written out, 1 - x cancels against terms near 1, so this form can use
 * y and keeps its digits when x is close to 1 and a is large.
 */
function incompleteBetaFraction(x: number, y: number, a: number, b: number): number {
  const aboveCentre = a * y - b * x;
  // 1 + d(2m) + d(2m + 1) in the notation of 8.17.23, where d(0) = 0.
  const denominator = (m: number) => {
    const even = m === 0 ? 0 : (m / (a + 2 * m - 1)) * ((b - m) / (a + 2 * m)) * x;
    return even + ((a + m) / (a + 2 * m)) * ((aboveCentre + m * y) / (a + 2 * m + 1)) +
      (m / (a + 2 * m)) * ((2 * a + 3 * m + 2) / (a + 2 * m + 1)) + a / (a + 2 * m) / (a + 2 * m + 1);
  };
  const first = denominator(0);
  let previous = first;
  const fraction = continuedFraction((m) => {
    const current = denominator(m);
    const product =
      ((a + (m - 1)) / (a + 2 * (m - 1))) * ((a + b + (m - 1)) / (a + 2 * m - 1)) * x *
      (m / (a + 2 * m - 1)) * ((m - b) / (a + 2 * m)) * x;
    const coefficient = product / previous / current;
    previous = current;
    return coefficient;
  });
  return Math.min(1, (betaPower(x, y, a, b) / a / first) * fraction);
}

/**
 * I_x(a, b) for small b, from the series for its complement (DLMF 8.17.7 with a
 * and b exchanged). The first term's distance from 1 is taken with expm1.
 */
function incompleteBetaSmallShape(y: number, a: number, b: number): number {
  // ln Gamma(a + b) - ln Gamma(a) = b * (mean digamma over the interval), by three-point
  // Gauss quadrature, after moving a up by one with DLMF 5.5.1.
  const middle = a + 1 + b / 2;
  const offset = (b / 2) * Math.sqrt(3 / 5);
  const meanDigamma = (5 * digamma(middle - offset) + 8 * digamma(middle) + 5 * digamma(middle + offset)) / 18;
  const logGammaRise = b * meanDigamma - Math.log1p(b / a);
  const logFirst = b * Math.log(y) + logGammaRise - logGammaOnePlus(b);
  let coefficient = 1;
  let sum = 0;
  for (let n = 1; ; n++) {
    coefficient *= ((n - a) / n) * y;
    const term = (coefficient * b) / (b + n);
    sum += term;
    if (Math.abs(term) <= ROUNDING * Math.abs(sum)) break;
  }
  return Math.max(0, -Math.expm1(logFirst) - Math.exp(logFirst) * sum);
}

/** The regularised incomplete beta function I_x(a, b), for a, b > 0 and 0 <= x <= 1. */
export function incompleteBeta(x: number, a: number, b: number): number {
  return incompleteBetaPair(x, 1 - x, a, b);
}

/** x^a e^-x / Gamma(a), with the large terms cancelled as in `betaPower`. */
function gammaPower(a: number, x: number): number {
  return Math.sqrt(a / (2 * Math.PI)) * Math.exp(logDeviance(x, a, x - a) - stirlingRemainder(a));
}

/** The regularised lower incomplete gamma function P(a, x), for a > 0 and x >= 0. */
export function incompleteGammaLower(a: number, x: number): number {
  if (!(a > 0 && a < Infinity && x >= 0)) return NaN;
  if (x === 0) return 0;
  if (x >= Math.max(a, 1)) return 1 - incompleteGammaFraction(a, x);
  // DLMF 8.7.1, first sum.
  let term = 1;
  let sum = 1;
  for (let k = 1; term > ROUNDING * sum; k++) {
    term *= x / (a + k);
    sum += term;
  }
  return Math.min(1, (gammaPower(a, x) / a) * sum);
}

/** The regularised upper incomplete gamma function Q(a, x), for a > 0 and x >= 0. */
export function incompleteGammaUpper(a: number, x: number): number {
  if (!(a > 0 && a < Infinity && x >= 0)) return NaN;
  if (x === 0) return 1;
  if (x >= Math.max(a, 1)) return incompleteGammaFraction(a, x);
  if (a >= 1) return 1 - incompleteGammaLower(a, x);
  // For small a the result is near 0, so 1 - P would lose it: DLMF 8.7.1, second
  // sum, with the distance of its first term from 1 taken with expm1.
  const logFirst = a * Math.log(x) - logGammaOnePlus(a);
  let power = 1;
  let sum = 0;
  for (let k = 1; ; k++) {
    power *= -x / k;
    const term = (power * a) / (a + k);
    sum += term;
    if (Math.abs(term) <= ROUNDING * Math.abs(sum)) break;
  }
  return -Math.expm1(logFirst) - Math.exp(logFirst) * sum;
}

/** Q(a, x) for x >= a: the even part of DLMF 8.9.2. */
function incompleteGammaFraction(a: number, x: number): number {
  if (x === Infinity) return 0;
  const excess = x - a;
  const fraction = continuedFraction((k) => (k / (excess + 2 * k - 1)) * ((k - a) / (excess + 2 * k + 1)));
  return Math.min(1, (gammaPower(a, x) / (excess + 1)) * fraction);
}

/** Complementary error function, as an incomplete gamma function: DLMF 7.11.2. */
export function erfc(x: number): number {
  const upper = incompleteGammaUpper(0.5, x * x);
  return x < 0 ? 2 - upper : upper;
}

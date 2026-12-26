# Sources

No code was adapted from any library, so no third-party licence applies. SciPy's xsf, stdlib, statsmodels and JAMA are named in the specification, but their files were not opened. "Own" is what was worked out for this package. DLMF is the NIST Digital Library of Mathematical Functions, https://dlmf.nist.gov, read in December 2026.

| Function | Written from | Own |
|---|---|---|
| `lgamma` | DLMF 5.7.3 (series about 2), 5.5.1 (recurrence), 5.11.1 (Stirling's series) | Choice of ranges; coefficients computed to 50 digits |
| `digamma`, `trigamma` | DLMF 5.5.2, 5.11.2, 5.15.5, 5.15.8 | Choice of range |
| `inverseTrigamma` | Smyth 2004, appendix | One more term at each extreme, from the series of trigamma |
| `incompleteBeta` | DLMF 8.17.4, 8.17.7, 8.17.22, 8.17.23; summed by 3.10.13 to 3.10.15; even part of a continued fraction, 1.12(iv) | The form of the even part in terms of 1 - x; the front factor from 5.11.1; the branch for b below 0.03 |
| `incompleteGammaUpper`, `incompleteGammaLower` (internal) | DLMF 8.7.1, 8.9.2, summed as above | The front factor from 5.11.1; the branch for a below 1 |
| `erfc` | DLMF 7.11.2 | |
| `normalUpper`, `normalTwoSided`, `tUpper`, `tTwoSided`, `fUpper`, `chiSquareUpper` | Definitions of the distributions | Leading power for huge t; normal from df 1e15 |
| `chiSquareQuantile` | Newton's method | Starting points, bracketing |
| `hypergeometricUpper` | Definition of the distribution | Summing relative to the most likely term |
| `benjaminiHochberg` | Benjamini and Hochberg 1995, as described in the specification | |
| `lowess` | Cleveland 1979, as described in the specification | Choice of points when interpolating |
| `interpolateClamped` | Specification | |
| `fitLinearModels` | Modified Gram-Schmidt least squares, general knowledge | |
| `solvePositiveDefinite` (internal) | The definition of the factorisation L D L' | |
| `leadingEigenvectors` (internal) | Jacobi's idea of turning pairs of columns until they are at right angles; the angle is worked out from that condition | All of the code |
| `estimateVariancePrior` | Smyth 2004, section 6.2 | |
| `testContrast` | Smyth 2004, sections 3 and 4; McCarthy and Smyth 2009 | |
| `keepExpressed` | Specification | |
| `scalingFactors` | Robinson and Oshlack 2010, "Trimmed mean of M-values", with the specification's rules for trimming | |
| `logCpm` | Specification | |
| `precisionWeights` | Law et al. 2014, "voom variance modeling" | Fitted values taken as contrasts |
| `sampleWeights` | Ritchie et al. 2006, equations 6 to 20 (likelihood, slope, expected curvature); the specification for the made-up genes | Observed curvature; step control. The rule on which patterns of variance to estimate, and its derivation, are the specification's |
| `precisionAndSampleWeights` | Liu et al. 2015, "Implementation" | |
| `testSets` | Wu and Smyth 2012, with the formula as given in the specification | |
| `removeBatch` | Least squares, general knowledge | |
| `test/high-precision.py` | DLMF 5.11.1, 5.11.2, 8.7.1, 8.17.8; Machin's formula for pi | |
| `test/helpers.ts`, `fixedRandom` | Park and Miller's minimal standard generator; Box and Muller's transform | |

## How the papers were read

- Smyth 2004: section 6.2 and the appendix, in the author's PDF (https://gksmyth.github.io/pubs/ebayes.pdf).
- Law 2014 (PMC4053721), Ritchie 2006 (PMC1564422), Liu 2015, Robinson and Oshlack 2010 (PMC2864565), McCarthy and Smyth 2009, Wu and Smyth 2012 (PMC3458527): the web pages, through a tool that reports their text. In the last three the formulas are pictures it could not read. Those formulas are from the specification's wording and the papers' text around them.
- Cleveland 1979, Benjamini and Hochberg 1995, Chen, Lun and Smyth 2016: not opened. The specification describes what was needed.

# Admission

| Incident | Sim Hours id | Version | Result | Date passed |
|---|---|---|---|---|
| Routing was off, but the cheap model still ran | 457kenanmengistu-routing-off-but-not-off | 1.0.0 | admitted | 2026-12-09 |
| Cache hit rate fell to zero overnight | 457kenanmengistu-cache-hit-rate-zero | 1.0.0 | admitted | 2026-12-09 |
| Sessions stall on rate-limit errors at the afternoon peak | 457kenanmengistu-afternoon-429s | 1.0.0 | admitted | 2026-12-09 |

World: software/457kenanmengistu-copperline-pi-routing v1.0.0 (checklist: compiles, software domain,
observability, enough components: fill in from the project page).

Notes: the first two world uploads failed: the id had to be in the software domain, and the world
needed a software-library component (added: software/model-router@1.0.0 as routing-engines).

# Audyty podpowiedzi Coacha

`pnpm audit-coach --games 36 --per-game 10 --iters 1500 --deck docs/ratings/johnny-royce-river.txt --seed audit1`:
boty Strong grają listami z mety symulatora (i talią gracza); przy decyzjach obu graczy Coach jest pytany jak we
wtyczce (tylko z tego, co gracz wie), a jego najlepszy ruch przechodzi kontrole.

| Kontrola | Co znaczy | 2026-12-06 przed | po |
|---|---|---|---|
| idleGear | Gear na Legendzie, która zostaje w strefie Legend (bez Go Solo) i nic z niego nie ma | 4 | **0** |
| redundant | Gear ze słowem kluczowym, które Unit już ma, bez siły | 0 | 0 |
| noEffect | Program albo umiejętność, po której nic się na stole nie zmienia | 0 | 0 |
| losingAttack | atak na Unit, w którym Twój ginie, a nic nie zyskujesz | 0 | 0 |
| shortSearch | 4x dłuższe liczenie daje ruch lepszy o ≥ 5 pkt | 40 | 31 |

360 pozycji w każdym przebiegu. „Przed” = stara ocena pozycji i polityka symulacji (`CPAI_EVAL_RAW=1`).
shortSearch: przy 1500 symulacjach (tyle robiła wtyczka do 0.1.6 na jednym rdzeniu) Coach waha się zwłaszcza przy
wyborze kości Giga, Giga do kradzieży i karty do sprzedaży. Wtyczka od 0.1.7 liczy na kilku rdzeniach (Normal 3 s ≈
poziom „dłuższego liczenia”), od 0.1.8 kość Giga porównuje płasko z dwiema turami symulacji (jak rękę startową);
przebieg „po” był jeszcze bez tej zmiany. Przykłady: pliki `coach-audit-2026-12-06-*.md`.

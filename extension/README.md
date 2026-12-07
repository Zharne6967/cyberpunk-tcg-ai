# Cyberpunk TCG Coach — wtyczka do przeglądarki

Trener do nauki gry na **cyberpunk-tcg-sim.online**: przy Twojej decyzji pokazuje w małym okienku najlepszy
ruch z szansą na wygraną; klik w okienko rozwija 2 inne opcje, „dlaczego” i plan na turę. Liczy ten sam
uczciwy bot co „Coach” w naszej aplikacji — **wyłącznie z tego, co widzisz Ty** (ręka rywala, kolejność talii
i zakryte karty są dla niego tak samo nieznane jak dla Ciebie) — i to na Twoim komputerze, nic nie jest
nigdzie wysyłane.

## Aktualizacja
Najpewniej: `chrome://extensions` → przy starym „Cyberpunk TCG Coach” **Usuń**, potem **Załaduj rozpakowane** →
folder z nową wersją, na końcu odśwież stronę gry (F5). Przy podmianie plików w tym samym folderze wystarczy ikona
odświeżania (↻) przy wtyczce i F5 na stronie gry. Nie trzymaj dwóch wersji naraz.

## Gdy nie działa
Kliknij ikonę wtyczki (na stronie gry). Okienko pokazuje:
- **This page: …** — co wtyczka widzi na tej stronie: „Showing advice”, „Rival's turn”, „Coach is off”,
  „No game on this page yet”, albo dokładny powód, gdy coś nie gra:
  - „No word from the page yet: reload it (F5)” — skrypt wtyczki jeszcze nie odezwał się ze strony;
  - „The site's game is not on this page (/…)” — na tej podstronie nie ma gry (np. Deck Builder, Ranked);
  - „The game is here but could not be read: …” — gra jest, ale coś w jej stanie zatrzymało odczyt; ten sam
    tekst pokazuje okienko na stronie („Could not read the game: …”) — przyślij go, wtedy wiadomo, co poprawić;
- **Coach engine: ready** albo „not answering” (wtedy ↻ przy wtyczce w `chrome://extensions`);
- **Reset box position** — przywraca okienko w lewy górny róg.

## Instalacja (Chrome / Edge)
1. Rozpakuj `cyberpunk-tcg-coach.zip` do folderu (albo zbuduj sam: `node extension/build.mjs` → `extension/dist`).
2. Otwórz `chrome://extensions` (w Edge: `edge://extensions`) i włącz **Tryb dewelopera**.
3. **Załaduj rozpakowane** → wskaż folder z plikiem `manifest.json`.
4. Przypnij ikonę wtyczki; klik w nią = przełącznik **Coach** (włącz / wyłącz). Gdy działa, na stronie gry
   widać okienko **COACH ON** (można je przeciągnąć za nagłówek).

## Gdzie działa
- ✅ **Solo** (gra z AI strony), **Hotseat** (dwie osoby przy jednym urządzeniu), **samouczek**, prywatny pokój
  z kodem (np. gra z kolegą, który wie, że masz trenera).
- ⛔ **Quick Play, publiczne lobby, Ranked, turnieje, Pre-release** — tam okienko pokazuje „COACH PAUSED”.
  Regulamin strony zabrania pomocy z zewnątrz w meczach, które się liczą („cheats … to manipulate matches,
  rankings … or tournament results”), a gra z obcymi przeciwnikami ma być uczciwa.

## Przycisk wtyczki (wersja 0.1.12)
- **Coach** — włącz / wyłącz; **Always show details** — szczegóły zawsze rozwinięte.
- **Thinking time** — ile Coach myśli nad decyzją: Fast 2 s, Normal 4 s, Deep 10 s, Max 20 s. Liczy na wszystkich
  rdzeniach procesora poza dwoma (do 16; ukryta strona wtyczki z Web Workerami). Gdy liczenie się zatnie, po
  czasie wraca krótka podpowiedź z jednego rdzenia zamiast wiecznego „Thinking…”.
- **YOUR DECK** — wklej swoją listę (tekst z deck buildera, także z nagłówkami `// Units (17)`, `// Sideboard (7)`)
  i kliknij **Save deck**. Coach gra nią, gdy strona nie pokazuje Twojej listy; pod spodem widać, co przeczytał
  („Johnny Royce River: 3 Legends, 41 cards, sideboard 7”) albo nieznane nazwy kart.
- **WHAT PEOPLE PLAY** — listy z publicznych raportów mety strony (cyberpunk-tcg-sim.online/meta: tygodniowy
  przegląd wszystkich gier online Standard, sezon Ranked, top 8 turniejów). Wtyczka czyta je sama raz dziennie
  (kilka stron); gdy strona ukrywa listę rywala, Coach gra przeciw najbardziej prawdopodobnej liście: z Legendami
  i kartami, które rywal już pokazał, i z największym udziałem w grach. W szczegółach okienka widać, którą listę
  przyjął („Rival's list is hidden: the likeliest meta list, …”).

## Okienko (wersja 0.1.12)
- **▶ co zrobić**: przy wyborze na stronie — dokładnie który przycisk kliknąć („Click CALL L1”, „Click TAKE D4 3”,
  „Click MINUS”, „Click KEEP”), pod spodem ten ruch w oficjalnych terminach; w Main Phase — ruch (np. „Play a Card: …”).
- **dlaczego**: najwyraźniejsza różnica na stole do Twojej następnej tury względem drugiej opcji (np. „+ Rival's Gigs:
  5,1 (6)”), a gdy różnic nie ma — szanse obu opcji.
- **plan tury**: „Then: …” — kolejne Twoje ruchy w tej turze, jak je widzi Coach.
- Klik w okienko (albo w przycisku wtyczki **Always show details**): plan krok po kroku, wszystkie powody, inne
  opcje z szansami i ich przyciskami, liczba symulacji.

## Co umie (wersja 0.1.12)
- **React Step**: gdy rywal atakuje — blok ([BLOCKER]), Call a Legend, karta Quick albo PASS; Coach odtwarza atak
  rywala w naszym silniku i liczy każdą odpowiedź.
- **Kto zaczyna** („Go first” / „Go second”) i **ręka startowa** („Keep” / „Mulligan”): każda opcja z szansą na
  wygraną z symulacji dwóch pierwszych tur obu graczy (przy małej różnicy obie opcje są podobnie dobre).
- Twoja **Main Phase** (zagranie, sprzedaż, Call a Legend, atak, Pass Turn) — także po atakach w tej samej turze —
  i **wybór kości Giga** na początku tury (tylko kości, którymi strona pozwala rzucić).
- **Wybory z efektów Twoich kart i ataków**: np. który Gig i o ile zmienić (Afterparty at Lizzie's), cel ataku
  („Rival Gig area” albo Jednostka), który Gig ukraść. Wtyczka odtwarza w naszym silniku Twój ostatni ruch z Main
  Phase, który do tego wyboru doprowadził, i liczy każdą opcję. Strona dzieli niektóre wybory na kroki (np. Gig →
  PLUS/MINUS → ile) — podpowiedź opisuje cały wybór naraz (np. „Adjust: D4 (4) → 3”).
- Wybory w turze rywala (po Twojej odpowiedzi na atak albo z jego zagrania) odtwarza z pozycji tej tury; te, których
  nie da się odtworzyć (karta z zakrytej ręki rywala, o której nic nie wiadomo), nadal tylko opisuje:
  „Your choice: …” albo „Rival is choosing”.
- Nie czyta jeszcze efektów „do końca tury” z kart programów — wtedy podpowiedź jest przybliżona.
- 0.1.12: **więcej mocy** — do 16 rdzeni, czasy 2 / 4 / 10 / 20 s (nowa opcja Max). **Płatność**: niebieska ramka
  na Legendach i Eddies do wydania; gdy można zapłacić różnymi Legendami, Coach liczy każdy wariant i mówi którym
  („Pay: …”). Poprawki z gier testowych na dwóch przeglądarkach w prywatnym pokoju: kradzież Gigów po „RIVAL GIGS”
  (także kilka Gigów po kolei), React Step, gdy strona oznacza atakującego jako zużytego, jedna opcja → „Click PASS”
  / „Click RIVAL GIGS”, CHOOSE TRIGGER (który efekt najpierw), kroki Radioport („LOOK AT L2”, „CALL FOR FREE” /
  „KEEP FACE-DOWN”) i Zetatech Faceplate, bez zawieszonego „Thinking…”. Lista talii z wtyczki wkleja się wprost do
  importu strony. W prywatnym pokoju strona ukrywa listę rywala — Coach zgaduje ją z mety i poprawia, gdy rywal
  pokazuje karty. Po „USE QUICK” w React Step: który Quick („Click PLAY DETONATE”, „Click USE RIVER”), potem wybór
  tej karty (Detonate: „Click DEFEAT Mantis Blades”). Wybór po bloku Augmented Negotiators (którą kartę odrzucasz),
  MaxTac Squadron na końcu tury (którą Legendę przygotować). Padre: Man of the Cross i Peace Offering: Coach liczy
  każdą parę Gigów w obu kierunkach („Set: D6 (3) → 5” — który Gig ustawić i na jaką wartość; wcześniej część par
  w ogóle nie była brana pod uwagę). Gear na odkrytej Legendzie (np. Mantis Blades na Johnnym) liczy się też jako
  karta pokazana przez rywala. **Wybory w turze rywala**: po Twojej odpowiedzi na jego atak (blok La Llorona →
  „increase a Gig”, Call Legendy w React Step → „choose one effect”, karta Quick) i z jego zagrań (np. Live with the
  Aftermath: którą swoją Jednostkę pokonujesz) — Coach odtwarza je z zapamiętanej pozycji tej tury. Przy kilku
  efektach naraz bierze krok karty, którą wskazuje strona (Dying Night: V's Pistol obok Zetatech Faceplate), a
  dobraną kartę bierze z ręki, którą pokazuje strona (Evelyn Parker: „Draw 1… discard 1”). Porównuje też Gigi obu
  graczy ze stołem na stronie (Padre kopiuje Gig na Twój → Twoja Meredith Stout; Rogue Amendiares: dwa odrzucenia
  po kolei; Augmented Negotiators po kilku krokach Gearów atakującego). „Discard 2”: Coach liczy każdą parę kart
  (wcześniej najwyżej 24 — przy 8 kartach część par w ogóle nie była brana pod uwagę). Z 1127 wyborów w testach
  z talią River (33 w turze rywala) 1125 dokładnie jak w grze — 2 pozostałe to „Call” zakrytej Legendy, której
  strona nie pokazuje (wcześniej 1020 z 1094, a w turze rywala żaden); w puli talii z mety 1372 z 1372.
  Którymi Legendami zapłacić, Coach liczy osobno po wyborze ruchu (jako opcje głównego przeszukiwania rozmywały
  je: bot z nimi wygrywał 28/64 = 43,8%).
- 0.1.11: Gear na Legendzie w strefie Legend tylko, gdy jego tekst coś tam daje (Radioport, Zetatech Faceplate) —
  także na Legendzie z Go Solo (np. „Mantis Blades → Royce” w 1. turze już się nie pojawi).
- 0.1.11: **podświetlanie na planszy** — zielona ramka na karcie, którą masz zagrać / sprzedać / którą atakujesz,
  pomarańczowa na celu (cel ataku, Unit pod Gear), ramka na kości Giga do rzucenia / ukradzenia; **„Pay: …”** pod
  ruchem — ile Eddies i które Legendy wydać (tak jak liczył Coach: najpierw Eddies, Legenda z {Spend} na końcu);
  **wybory** („RESPOND NOW” na stronie): cel ataku tylko spośród ataków tego Unita (zgłoszone: Coach podpowiadał
  Mantis Blades przy wyborze celu ataku Rockerboya), wybory z efektów wywołanych zużyciem (Radioport, Zetatech
  Faceplate), kolejne kroki tego samego efektu (River Ward: który Gear, potem na kogo), wezwania Legend, V: Streetkid
  „Trash 3”, wartości Gigów — z 730 wyborów w testach 674 dokładnie jak w grze (było 415). Sprzedaż na końcu tury jest zgodna z zasadami
  (raz na turę, w dowolnym momencie Main Phase); sprawdziłem regułę „zawsze najpierw sprzedaj” — bot z nią wygrał
  28/64 = 43,8% z botem bez niej, więc nie jest silniejsza (później widać, którą kartę opłaca się sprzedać po walce
  i dobraniu); gdy Eddie jest potrzebny w tej turze, Coach sprzedaje na początku.
- 0.1.10: Coach widzi obniżki kosztu z tej tury (np. Alt Cunningham: „Your next Program this turn plays for -1 €$…”
  — strona podaje koszt do zapłaty przy każdej karcie w ręce), a karty usunięte z gry nie wracają mu do talii.
- 0.1.9: sprawdzone w prawdziwym Chrome (gra Play vs AI Twoją talią): ukradzione Gigi i Gear na Legendach są
  czytane (wcześniej ponad połowa pozycji z ukradzionym Gigiem się nie wczytywała), kto może jeszcze atakować — wprost
  ze strony, bez „Pass Turn”, gdy strona nie daje END TURN; jedna kopia skryptu na kartę (podpowiedź po 3 s, nie 6 s);
  w szczegółach okienka czas liczenia.
- 0.1.8: Coach nie podpowiada już Gearu na Legendę, która zostaje w strefie Legend (np. Mandibular Upgrade na River
  Ward w 1. turze) — ocena pozycji liczyła taki Gear jak Gear na Unicie. Gdy dwa ruchy różnią się o mniej niż
  3 punkty, okienko pisze „≈ As good: …” zamiast wskazywać jeden.
- 0.1.7: Coach widzi zmiany siły z tej tury (Program, umiejętność Legendy); „Report a bad tip” w szczegółach
  okienka zapisuje złą podpowiedź z pozycją — w przycisku wtyczki **BAD TIPS → Download** daje plik do wysłania.
- 0.1.7: działa też, gdy strona nie pokazuje list talii (Twoja wklejona lista, lista rywala z raportów mety),
  liczy na kilku rdzeniach, ustawiany czas myślenia.
- 0.1.6: odczyt strony odporny na nietypowe dane (zamiast milczeć, pokazuje powód), po instalacji albo
  aktualizacji wtyczka sama startuje w otwartych już kartach gry (bez F5), działa też pod adresem z „www.”.
- 0.1.2: ocena pozycji z self-play (mocniejsze podpowiedzi). 0.1.3: Coach jest włączony, dopóki go nie wyłączysz
  (przycisk i okienko zawsze zgodne), okienko nie może zostać poza ekranem, diagnostyka w przycisku wtyczki.
- Wtyczka czyta stan gry, który strona trzyma w przeglądarce; jeśli strona zmieni jego format, okienko napisze
  „The coach could not read this position” — wtedy trzeba zaktualizować wtyczkę.

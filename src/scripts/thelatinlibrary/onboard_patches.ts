/* istanbul ignore file */

/**
 * Itemized HTML and OCR patch tables for TheLatinLibrary onboarding
 * (`src/scripts/thelatinlibrary/onboard.ts`).
 */

export type SinglePatch = [from: string, to: string, why: string];
export type RepeatPatch = [
  from: string,
  to: string,
  expectedCount: number,
  why: string
];

export const PLINY_PANEGYRICUS_PATCHES: [string, string, string][] = [
  [
    "antea conditiorem, nunc",
    "antea conditorem, nunc",
    "OCR typo conditiorem for conditorem (ch. 1)",
  ],
  [
    "puram castamquem mentem",
    "puram castamque mentem",
    "OCR typo castamquem for castamque (ch. 3)",
  ],
  [
    "<p>\n <br> <b>XII.</b> \n</p>",
    "<p><b>XII.</b></p>",
    "stray <br> inside chapter XII heading paragraph",
  ],
  [
    "quidquid attingerant, referrent?",
    "quidquid attigerant, referrent?",
    "OCR typo attingerant for attigerant (ch. 43)",
  ],
  [
    "imagines abietas, excoctasque",
    "imagines abiectas, excoctasque",
    "OCR typo abietas for abiectas (ch. 52)",
  ],
  [
    "interesset reipubliciae, si",
    "interesset reipublicae, si",
    "OCR typo reipubliciae for reipublicae (ch. 60)",
  ],
  [
    "Caesaris, cuis est, ut",
    "Caesaris, cuius est, ut",
    "OCR typo cuis for cuius (ch. 69)",
  ],
  ["O de dignum, qui", "O te dignum, qui", "OCR typo O de for O te (ch. 70)"],
  [
    "votorum adiecises, UT",
    "votorum adiecisses, UT",
    "OCR typo adiecises for adiecisses (ch. 72)",
  ],
  [
    "iterum interumque consulem",
    "iterum iterumque consulem",
    "OCR typo interumque for iterumque (ch. 79)",
  ],
  [
    "precibus occurat.",
    "precibus occurrat.",
    "OCR typo occurat for occurrat (ch. 79)",
  ],
  [
    "praecipue, Capitolone Iupiter",
    "praecipue, Capitoline Iupiter",
    "OCR typo Capitolone for Capitoline (ch. 94)",
  ],
];

export const FRONTINUS_AQUA_PATCHES: Record<
  number,
  [string, string, string][]
> = {
  1: [
    [
      "ad Spem Veterm in",
      "ad Spem Veterem in",
      "OCR typo Veterm for Veterem (ch. 5)",
    ],
    [
      "condita quandringentesimo octogesimo",
      "condita quadringentesimo octogesimo",
      "OCR typo quandringentesimo for quadringentesimo (ch. 6)",
    ],
    [
      "non sine admratione, eam",
      "non sine admiratione, eam",
      "OCR typo admratione for admiratione (ch. 9)",
    ],
    [
      "Anio Vetus, similter suffecturus",
      "Anio Vetus, similiter suffecturus",
      "OCR typo similter for similiter (ch. 18)",
    ],
    [
      "septimum miliarum contectis",
      "septimum miliarium contectis",
      "OCR typo miliarum for miliarium (ch. 19)",
    ],
    [
      "ac proprio canali et nomine venit ( hae tres",
      "ac proprio canali et nomine venit — hae tres",
      "OCR typo ( for em-dash — (ch. 19)",
    ],
    [
      "digitorum\r\naut aut unicarum mensuram",
      "digitorum\r\naut ad unciarum mensuram",
      "OCR typo aut aut unicarum for aut ad unciarum (ch. 24)",
    ],
    [
      "unciae in pApula cita hunc observatur.",
      "unciae in Apulia adhuc observatur.",
      "OCR typo pApula cita hunc for Apulia adhuc (ch. 24)",
    ],
    [
      "rationi et commenatriis, exceptis",
      "rationi et commentariis, exceptis",
      "OCR typo commenatriis for commentariis (ch. 34)",
    ],
    [
      "digitos quinque S &middot; <b>–</B>",
      "digitos quinque S <b>–</B>",
      "stray &middot; before uncia fraction sign (ch. 47)",
    ],
    [
      "<b>– ,&nbsp;</B>",
      "<b>–,</B>&nbsp;",
      "space before comma after uncia sign (ch. 39)",
    ],
    [
      "<b>– </B>.",
      "<b>–</B>.",
      "space before period after uncia sign (ch. 62)",
    ],
    [
      "<b>–\r\n</B>.",
      "<b>–</B>.",
      "newline space before period after uncia sign (ch. 50)",
    ],
  ],
  2: [
    [
      "septem, lacibbus\nXIII",
      "septem, lacibus\nXIII",
      "OCR typo lacibbus for lacibus (ch. 82)",
    ],
    // Note: ch. 86 numeral corruptions (`CC XI VI`, `octingentae XV V`) are left
    // untouched pending direct verification against Krohn (1922).
    [
      "epistula principiis continebit",
      "epistula principis continebit",
      "OCR typo principiis for principis (ch. 109)",
    ],
    [
      "foramen novum fiat, eius hac lege nihilum rogatur.",
      'foramen novum fiat, eius hac lege nihilum rogatur."',
      "missing closing quotation mark at end of lex Quinctia (ch. 129)",
    ],
  ],
};

export const FRONTINUS_AQUA_REPLACE_ALL: Record<
  number,
  [string, string, number, string][]
> = {
  1: [
    [
      "Ò",
      "–",
      36,
      "legacy Symbol-font byte 0xD2 (uncia 1/12) normalized to en-dash – (U+2013)",
    ],
    [
      "&pound;",
      "ℒ",
      30,
      "legacy &pound; entity (semuncia 1/24) normalized to ℒ (U+2112, matching Maecianus)",
    ],
    [
      `<font face="Symbol">'`,
      `<font face="Symbol">℈`,
      47,
      "legacy Symbol-font apostrophe (scripulum 1/288) normalized to Krohn's ℈ (U+2108)",
    ],
    [
      "<b>–</B> ,",
      "<b>–</B>,",
      5,
      "stray space before comma after uncia sign (chs. 41-63)",
    ],
    [
      "ℒ ,",
      "ℒ,",
      3,
      "stray space before comma after semuncia sign (chs. 53-62)",
    ],
    [
      "ℒ ;",
      "ℒ;",
      2,
      "stray space before semicolon after semuncia sign (chs. 41, 59)",
    ],
    [
      "= ,",
      "=,",
      2,
      "stray space before comma after sextans sign (chs. 56, 62)",
    ],
  ],
  2: [
    [
      "&sect;",
      "ↀ",
      9,
      "legacy &sect; entity normalized to Roman numeral one thousand ↀ (U+2180)",
    ],
  ],
};

export const HYGINUS_ASTRONOMIA_PATCHES: Record<
  number,
  [string, string, string][]
> = {
  1: [
    [
      "paralleli V, ini quibus tota",
      "paralleli V, in quibus tota",
      "OCR typo ini for in (1.6)",
    ],
    [
      "quae finie est ab aestivo",
      "quae finis est ab aestivo",
      "OCR typo finie for finis (1.8)",
    ],
  ],
  2: [
    [
      "cum filio intere sidera collocavit",
      "cum filio inter sidera collocavit",
      "OCR typo intere for inter (2.1)",
    ],
    [
      "Iove essset compressa",
      "Iove esset compressa",
      "OCR typo essset for esset (2.1)",
    ],
    [
      "est profectus.Qui hortum",
      "est profectus. Qui hortum",
      "missing space after period (2.3)",
    ],
    ["hunc ini puteum se", "hunc in puteum se", "OCR typo ini for in (2.4)"],
    [
      "de qua posteriusdicemus;",
      "de qua posterius dicemus;",
      "glued words posteriusdicemus (2.4)",
    ],
    [
      "Se quo etiam Panyasis",
      "De quo etiam Panyasis",
      "OCR typo Se for De (2.6)",
    ],
    [
      "<b>VII. LYRA</b> intere sidera",
      "<b>VII. LYRA</b> inter sidera",
      "OCR typo intere for inter (2.7)",
    ],
    [
      "memoriae prodi est causa.",
      "memoriae prodita est causa.",
      "OCR typo prodi for prodita (2.8)",
    ],
    [
      "Huius in numero sinistro Capra",
      "Huius in humero sinistro Capra",
      "OCR typo numero for humero (2.13)",
    ],
    [
      "dictus, supraScorpionem constituitur",
      "dictus, supra Scorpionem constituitur",
      "glued words supraScorpionem (2.14)",
    ],
    [
      "Getarum, qui suunt in Thracia",
      "Getarum, qui sunt in Thracia",
      "OCR typo suunt for sunt (2.14)",
    ],
    [
      "interficientem, qui te homines conplures",
      "interficientem, qui et homines conplures",
      "OCR typo te for et (2.14, Bunte 1875)",
    ],
    [
      "patria deinque deserta",
      "patria denique deserta",
      "OCR typo deinque for denique (2.14)",
    ],
    [
      "videretur, **? ferulam iactans",
      "videretur, ferulam iactans",
      "corrupt **? artifact not in Bunte 1875 (2.15)",
    ],
    [
      "<b>XVII. EQUUS.</b>",
      "<b>XVIII. EQUUS.</b>",
      "duplicate chapter numeral XVII. for XVIII. (2.18)",
    ],
    [
      "statim nuntiaverunt. qui gavisus",
      "statim nuntiaverunt. Qui gavisus",
      "lowercase after period (2.20)",
    ],
    [
      "reliquia autem Sisyphi fuisse",
      "reliqua autem Sisyphi fuisse",
      "OCR typo reliquia for reliqua (2.21)",
    ],
    [
      "ex Alyone autem et Neptuno",
      "ex Alcyone autem et Neptuno",
      "OCR typo Alyone for Alcyone (2.21)",
    ],
    [
      "cogitans ab Iovis Dodonaei oraculum",
      "cogitans ad Iovis Dodonaei oraculum",
      "OCR typo ab for ad (2.23)",
    ],
    [
      "Apolline Aesculapiumprocreasse",
      "Apolline Aesculapium procreasse",
      "glued words Aesculapiumprocreasse (2.40)",
    ],
    [
      "ut erraticas,o ita planetas",
      "ut erraticas, ita planetas",
      "stray o after comma (2.42)",
    ],
    [
      "<b>XLII.</b> Praeterea ostenditur",
      "<b>XLIII.</b> Praeterea ostenditur",
      "duplicate chapter numeral XLII. for XLIII. (2.43)",
    ],
  ],
  3: [
    [
      "in genu I, ini poplite I",
      "in genu I, in poplite I",
      "OCR typo ini for in (3.5)",
    ],
    [
      "Sunt omnis XVIIII.",
      "Sunt omnino XVIIII.",
      "OCR typo omnis for omnino (3.5)",
    ],
    [
      "humero sinistrousque ad zonam",
      "humero sinistro usque ad zonam",
      "glued words sinistrousque (3.12)",
    ],
    [
      "quae ini ventre velut",
      "quae in ventre velut",
      "OCR typo ini for in (3.16)",
    ],
    [
      "claram I, ini pectore I",
      "claram I, in pectore I",
      "OCR typo ini for in (3.17)",
    ],
    [
      "caput coniungensPistricis.",
      "caput coniungens Pistricis.",
      "glued words coniungensPistricis (3.19)",
    ],
    ["sub ventretres,", "sub ventre tres,", "glued words ventretres (3.19)"],
    [
      "corporis parte hic habet",
      "corporis parte. Hic habet",
      "missing period before Hic (3.22)",
    ],
    [
      "hiemali circulocollocatus",
      "hiemali circulo collocatus",
      "glued words circulocollocatus (3.26)",
    ],
    [
      "superius diximus. hic praeceps",
      "superius diximus. Hic praeceps",
      "lowercase after period (3.26)",
    ],
    [
      "in cauda II, Omnino est",
      "in cauda II. Omnino est",
      "comma for period before Omnino (3.27)",
    ],
    [
      "sinistro cubito Igrandem,",
      "sinistro cubito I grandem,",
      "glued numeral Igrandem (3.28)",
    ],
    [
      "&lt;Omnino>",
      "&lt;Omnino&gt;",
      "asymmetric HTML entity &lt;Omnino> (3.34)",
    ],
    [
      "ortus signorum. totus occidit",
      "ortus signorum. Totus occidit",
      "lowercase after period (3.37)",
    ],
    [
      "<b>XXXIII. ARA</b>",
      "<b>XXXVIII. ARA</b>",
      "misprinted chapter numeral XXXIII. for XXXVIII. (3.38)",
    ],
  ],
  4: [
    [
      "dies hodiernus fueris in",
      "dies hodiernus fuerit in",
      "OCR typo fueris for fuerit (4.2)",
    ],
    [
      "Taurus, Geminis, Cancer",
      "Taurus, Gemini, Cancer",
      "OCR typo Geminis for Gemini (4.3)",
    ],
    [
      "sui corporisduorum locum",
      "sui corporis duorum locum",
      "glued words corporisduorum (4.5)",
    ],
    [
      "id &lt;e>venire posse",
      "id &lt;e&gt;venire posse",
      "asymmetric HTML entity &lt;e> (4.8)",
    ],
    [
      "in die av nocte verti",
      "in die ac nocte verti",
      "OCR typo av for ac (4.10)",
    ],
    [
      "et occidere. igitur convenit",
      "et occidere. Igitur convenit",
      "lowercase after period (4.11)",
    ],
    [
      "circumductionem sphaerae,quam quod",
      "circumductionem sphaerae, quam quod",
      "missing space after comma (4.11)",
    ],
    [
      "Persei [110] caput",
      "Persei caput",
      "embedded Bunte 1875 page number [110] (4.12)",
    ],
    [
      "Aquila et Sagitta Ara",
      "Aquila et Sagitta, Ara",
      "missing comma between Sagitta and Ara (4.12)",
    ],
    [
      "diximus, +quod videtur",
      "diximus, †quod videtur",
      "ASCII crux + normalized to dagger † (4.13)",
    ],
    [
      "dicemus (etis alia conati",
      "dicemus (etsi alia conati",
      "OCR typo etis for etsi (4.14)",
    ],
    ["absit a lune et", "absit a luna et", "OCR typo lune for luna (4.14)"],
    [
      "tonum anum et dimidium.",
      "tonum unum et dimidium.",
      "OCR typo anum for unum (4.14)",
    ],
  ],
};

export const APULEIUS_DE_DEO_SOCRATIS_PATCHES: [string, string, string][] = [
  [
    "cernimus ...vos, o clarissima",
    "cernimus ... vos, o clarissima",
    "missing space after ellipsis (ch. 1)",
  ],
  [
    "Attio Navio  <N>avem velificet",
    "Attio Navio  &lt;N&gt;avem velificet",
    "unescaped editorial <N> tag collides with HTML parser (ch. 7)",
  ],
  [
    "cognoscatis.  XV  Nam quodam",
    "cognoscatis.\n</p>\n\n<p>\n<B>XV.</B> Nam quodam",
    "chapter XV merged inline inside chapter XIV",
  ],
  [
    "ad dicendum exhor<TA>tus est?",
    "ad dicendum exhor&lt;TA&gt;tus est?",
    "unescaped editorial <TA> tag collides with HTML parser (ch. 17)",
  ],
  [
    "philosophiae [pari similitudini",
    "philosophiae pari similitudini",
    "stray unclosed [ before pari (ch. 21)",
  ],
  [
    "scrupulosissimo  culto, insolentissimo",
    "scrupulosissimo  cultu, insolentissimo",
    "OCR typo culto for cultu (ch. 3)",
  ],
  [
    "suapte netura remotas",
    "suapte natura remotas",
    "OCR typo netura for natura (ch. 3)",
  ],
  [
    "numquam se deum se deum cum homine",
    "numquam se deum cum homine",
    "dittography se deum se deum (ch. 5)",
  ],
  [
    "usque ad  citiman lunae",
    "usque ad  citimam lunae",
    "OCR typo citiman for citimam (ch. 8)",
  ],
  [
    "victus ommis in terra",
    "victus omnis in terra",
    "OCR typo ommis for omnis (ch. 8)",
  ],
  [
    "ingenio si etiam cultoribus",
    "ingenio sit etiam cultoribus",
    "OCR typo si for sit (ch. 9)",
  ],
  [
    "quam plumbi robus et lapis",
    "quam plumbi robur et lapis",
    "OCR typo robus for robur (ch. 10)",
  ],
  [
    "tranquillitate, exulant.",
    "tranquillitate exulant.",
    "stray comma before exulant (ch. 12)",
  ],
  [
    "pro cuisque more loci",
    "pro cuiusque more loci",
    "OCR typo cuisque for cuiusque (ch. 14)",
  ],
  [
    "corpus  annis habere, animum",
    "corpus  annis hebere, animum",
    "OCR typo habere for hebere (ch. 17, Thomas 1908)",
  ],
  [
    "cum rebus crepis et adflictis",
    "cum rebus trepidis et adflictis",
    "OCR typo crepis for trepidis (ch. 18)",
  ],
  [
    "tacent  nemque mutuo",
    "tacent  nempe mutuo",
    "OCR typo nemque for nempe (ch. 18)",
  ],
  [
    "Quia potius non quoque Socratis",
    "Quin potius non quoque Socratis",
    "OCR typo Quia for Quin (ch. 21)",
  ],
  [
    "non esse significem;",
    "non esse artificem;",
    "OCR typo significem for artificem (ch. 21)",
  ],
];

export const APULEIUS_DE_MUNDO_PATCHES: [string, string, string][] = [
  [
    "Faustine fili? virtutis",
    "Faustine fili, virtutis",
    "stray ? for comma after Faustine fili (praef.)",
  ],
  [
    "Cuius cardinem &#151; sic enim dixerim kentron &#151; robustum",
    "Cuius cardinem &mdash; sic enim dixerim kentron &mdash; robustum",
    "Windows-1252 &#151; entities normalized to &mdash; (ch. 1)",
  ],
  [
    "Deinde lolis est orbis",
    "Deinde Solis est orbis",
    "OCR typo lolis for Solis (ch. 2)",
  ],
  [
    "insulis, villuis urbibusque",
    "insulis, villis urbibusque",
    "OCR typo villuis for villis (ch. 4)",
  ],
  [
    "cuius cultore sumus",
    "cuius cultores sumus",
    "OCR typo cultore for cultores (ch. 4)",
  ],
  ["vehit teram;", "vehit terram;", "OCR typo teram for terram (ch. 5)"],
  [
    "ab ipsi fontibus Nili",
    "ab ipsis fontibus Nili",
    "OCR typo ipsi for ipsis (ch. 7)",
  ],
  [
    "venti generantur.Nec enim aliud est",
    "venti generantur. Nec enim aliud est",
    "missing space after period (ch. 10)",
  ],
  [
    "Hunc spiritum dicimus,licet spiritus ille",
    "Hunc spiritum dicimus, licet spiritus ille",
    "missing space after comma (ch. 10)",
  ],
  [
    "spiritu proflant;flabris",
    "spiritu proflant; flabris",
    "missing space after semicolon (ch. 12)",
  ],
  [
    "sapiens, halec de ventis",
    "sapiens, haec de ventis",
    "OCR typo halec for haec (ch. 13)",
  ],
  [
    "intervallorum fratione conversa",
    "intervallorum ratione conversa",
    "OCR typo fratione for ratione (ch. 13)",
  ],
  [
    "tamen graecma lingua aparktias",
    "tamen graeca lingua aparktias",
    "OCR typo graecma for graeca (ch. 13)",
  ],
  [
    "Fallunt imaginen irides",
    "Fallunt imaginem irides",
    "OCR typo imaginen for imaginem (ch. 16)",
  ],
  [
    "effantes futura? quod in oraculis",
    "effantes futura, quod in oraculis",
    "stray ? for comma mid-sentence (ch. 17)",
  ],
  [
    "contingere,particulatim",
    "contingere, particulatim",
    "missing space after comma (ch. 19)",
  ],
  [
    "[pessimi optimis congregati.",
    "pessimi optimis congregati.",
    "stray unclosed [ before pessimi (ch. 19)",
  ],
  [
    "ab hunc modum est elocutus:",
    "ad hunc modum est elocutus:",
    "OCR typo ab for ad (ch. 20)",
  ],
  [
    "siderum facibus oravit,",
    "siderum facibus ornavit,",
    "OCR typo oravit for ornavit (ch. 21)",
  ],
  [
    "modo vel potesate.",
    "modo vel potestate.",
    "OCR typo potesate for potestate (ch. 21)",
  ],
  [
    "inmensus curbisus rapidus,",
    "inmensus cursibus rapidus,",
    "OCR typo curbisus for cursibus (ch. 22)",
  ],
  [
    "cum vel ter se ventorum proelia",
    "cum vel inter se ventorum proelia",
    "OCR typo ter se for inter se (ch. 22)",
  ],
  [
    "ad omnem salvaria sunt",
    "ad omnem salutaria sunt",
    "OCR typo salvaria for salutaria (ch. 23)",
  ],
  [
    "non autem mai etati dei conveniens",
    "non autem maiestati dei conveniens",
    "split/corrupted mai etati for maiestati (ch. 24)",
  ],
  [
    "de potestate evis amplius",
    "de potestate eius amplius",
    "OCR typo evis for eius (ch. 25)",
  ],
  [
    "amplius minusuae rebus",
    "amplius minusve rebus",
    "OCR typo minusuae for minusve (ch. 25)",
  ],
  [
    "Darius potentissimis reges fuerunt;",
    "Darius potentissimi reges fuerunt;",
    "OCR typo potentissimis for potentissimi (ch. 26)",
  ],
  [
    "sustinebant.Erant inter eos",
    "sustinebant. Erant inter eos",
    "missing space after period (ch. 26)",
  ],
  [
    "venatibus ugendis provinciam",
    "venatibus agendis provinciam",
    "OCR typo ugendis for agendis (ch. 26, Thomas 1908)",
  ],
  [
    "omne caelum ,simplici circumactu",
    "omne caelum, simplici circumactu",
    "space before comma (ch. 29)",
  ],
  [
    "Iovis clarum fulgagensque sexies",
    "Iovis clarum fulgensque sexies",
    "OCR typo fulgagensque for fulgensque (ch. 29, Thomas 1908)",
  ],
  [
    "atque obitu singulorum.",
    "atque obitus singulorum.",
    "OCR typo obitu for obitus (ch. 29)",
  ],
  [
    "mundi salutem, tuetur deus,",
    "mundi salutem tuetur deus,",
    "stray comma after salutem (ch. 32)",
  ],
  [
    "fuisse cognovimus.Namque eos",
    "fuisse cognovimus. Namque eos",
    "missing space after period (ch. 34)",
  ],
  [
    "dies dicitur;reus purgandi",
    "dies dicitur; reus purgandi",
    "missing space after semicolon (ch. 35)",
  ],
  [
    "supplicii locum dicitur,",
    "supplicii locum ducitur,",
    "OCR typo dicitur for ducitur (ch. 35)",
  ],
  [
    "omnium animalius agrestium",
    "omnium animalium agrestium",
    "OCR typo animalius for animalium (ch. 36)",
  ],
  [
    "pan gar hempeton plegei",
    "pan gar herpeton plegei",
    "transliteration typo hempeton for herpeton (ch. 36)",
  ],
  [
    "Zeus hysteros, archikeraukos;",
    "Zeus hysteros, archikeraunos;",
    "transliteration typo archikeraukos for archikeraunos (ch. 37)",
  ],
  [
    "Zeus amthropos epleto",
    "Zeus anthropos epleto",
    "transliteration typo amthropos for anthropos (ch. 37)",
  ],
  [
    "sit adscripta . Adrasteia",
    "sit adscripta. Adrasteia",
    "space before period (ch. 38)",
  ],
];

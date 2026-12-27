export function getTimeGreetingBn(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return 'শুভ সকাল';
  if (hour >= 12 && hour < 16) return 'শুভ দুপুর';
  if (hour >= 16 && hour < 18) return 'শুভ বিকাল';
  if (hour >= 18 && hour < 21) return 'শুভ সন্ধ্যা';
  return 'শুভ রাত্রি';
}

function toTitleCase(word: string): string {
  const clean = word.trim();
  if (!clean) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

const SKIP_PREFIXES = new Set([
  'md',
  'mohammad',
  'mohammed',
  'muhammad',
  'mr',
  'mrs',
  'ms',
  'miss',
  'mst',
  'most',
  'dr',
  'engr',
  'sk',
  'sheikh',
]);

const MALE_PREFIXES = new Set([
  'md',
  'mohammad',
  'mohammed',
  'muhammad',
  'mr',
  'mister',
]);

const FEMALE_PREFIXES = new Set([
  'mrs',
  'ms',
  'miss',
  'mst',
  'most',
  'missus',
  'madam',
  'maam',
  'মিসেস',
  'মোছাঃ',
  'মোছা',
  'মোসাম্মৎ',
]);

// Bangladeshi, South Asian, and international female names & surname markers
const FEMALE_NAME_MARKERS = new Set([
  // Bangladeshi / South Asian female surname / middle markers
  'akter', 'akhter', 'aktar', 'akhtar', 'khatun', 'khatoon', 'begum', 'begom',
  'sultana', 'parvin', 'parveen', 'yeasmin', 'yasmin', 'yasmeen', 'jahan',
  'nesa', 'nessa', 'bibi', 'banu', 'bano', 'khanom', 'khanam', 'khannom',
  'nahar', 'ferdousi', 'ferdoushi', 'devi', 'debi', 'rani', 'bala', 'kumari',
  // Common Bangladeshi / Muslim / Hindu / International female first names
  'afroza', 'afroja', 'afsana', 'aklima', 'aleya', 'alifa', 'aliya', 'amena',
  'amina', 'amira', 'anannya', 'ananya', 'anika', 'anindita', 'anisah', 'anita',
  'anjali', 'anjuman', 'anna', 'annika', 'anwara', 'aparajita', 'aparna', 'arifa',
  'arju', 'arpita', 'asha', 'ashrafi', 'asma', 'asmani', 'atiya', 'ayesha',
  'aziza', 'azmira', 'bably', 'baby', 'banani', 'barsha', 'basanti', 'bashira',
  'beauty', 'bela', 'bilkis', 'bithi', 'bonna', 'bonny', 'bristi', 'bulbuli',
  'champa', 'chandni', 'chandrima', 'charu', 'chumki', 'dalia', 'debashree',
  'deepa', 'diba', 'dilara', 'dilruba', 'dipa', 'dipali', 'dipika', 'disha',
  'dola', 'dolon', 'doyel', 'emily', 'emma', 'eva', 'fahmida', 'faiza',
  'farhana', 'faria', 'fariha', 'farjana', 'farzana', 'fatema', 'fatima',
  'firoza', 'fiza', 'flora', 'fousia', 'fowzia', 'fozia', 'gita', 'golapi',
  'gulshan', 'habiba', 'hafsa', 'halima', 'hamida', 'hana', 'hannah', 'hasina',
  'hasna', 'hawa', 'helena', 'hena', 'hosneara', 'humaira', 'humayra', 'ifrat',
  'ilma', 'inaya', 'iqra', 'irfat', 'irin', 'ishita', 'ishrat', 'israt',
  'jahanara', 'jannat', 'jannati', 'jannatul', 'jasmin', 'jasmine', 'jaya',
  'jeba', 'jennifer', 'jenny', 'jesmin', 'jharna', 'jhumur', 'jinia', 'joba',
  'josna', 'joya', 'jui', 'julekha', 'julia', 'julie', 'juthika', 'kajal',
  'kakoli', 'kalpana', 'kamrun', 'kaniz', 'karima', 'kashfia', 'khadija',
  'khaleda', 'khodeja', 'khusbu', 'khushi', 'kishori', 'kohinoor', 'kokila',
  'kolpona', 'kotha', 'krishna', 'kriya', 'kulsum', 'kumkum', 'laboni',
  'labony', 'laiba', 'laila', 'laili', 'lakshmi', 'lamia', 'lamiya', 'latifa',
  'laxmi', 'lija', 'lila', 'lilly', 'lily', 'lima', 'lina', 'lipi', 'liza',
  'lopa', 'lovely', 'lubna', 'lutfun', 'mahbuba', 'mahfuza', 'mahmuda',
  'maimuna', 'maisha', 'maliha', 'mansura', 'manzura', 'mariam', 'marium',
  'marufa', 'maryam', 'marzia', 'masuda', 'maysha', 'meher', 'meherun',
  'mehzabin', 'mim', 'mishkat', 'mithila', 'mohona', 'momena', 'mona',
  'monalisa', 'moni', 'monika', 'monira', 'monowara', 'morsheda', 'mou',
  'moumita', 'mouri', 'moushumi', 'mousumi', 'mukta', 'mumtaz', 'munia',
  'munira', 'muniya', 'munmun', 'munni', 'muntaha', 'munzura', 'mursheda',
  'muskan', 'nabila', 'nadia', 'nadiya', 'nafeesa', 'nafisa', 'naima', 'naira',
  'najma', 'najmun', 'nargis', 'nasima', 'nasrin', 'nawar', 'nazia', 'naziya',
  'nazma', 'nazneen', 'naznin', 'neela', 'nela', 'nelufa', 'nila', 'nilima',
  'nilufa', 'nilufar', 'nipa', 'nira', 'nirupama', 'nisha', 'nishat', 'nishi',
  'nitu', 'niyoti', 'noorjahan', 'nosiba', 'noushin', 'nowshin', 'nupur',
  'nurjahan', 'nusrat', 'oishi', 'oishy', 'olivia', 'orpa', 'orsha', 'panna',
  'papia', 'papiya', 'parul', 'payel', 'peya', 'piya', 'piyali', 'polly',
  'poly', 'poppy', 'pori', 'prapti', 'pratima', 'priti', 'priya', 'priyanka',
  'puja', 'pooja', 'purnima', 'pushpa', 'putul', 'rabeya', 'radha', 'rafa',
  'rafia', 'rahatun', 'rahima', 'raisa', 'raisah', 'rakhi', 'rakiba', 'rania',
  'ranjana', 'rashida', 'rasida', 'ratna', 'razia', 'razina', 'rebecca',
  'rehana', 'rekha', 'renu', 'reshma', 'ria', 'rihana', 'rima', 'rimi', 'rina',
  'rinki', 'ripa', 'ritu', 'riya', 'rokeya', 'roksana', 'roma', 'romana',
  'rosy', 'rozi', 'rozina', 'rubaiya', 'rubana', 'rubi', 'rubina', 'ruby',
  'ruhi', 'ruksana', 'ruma', 'rumana', 'runa', 'rupa', 'rupali', 'ruposhi',
  'sabera', 'sabiha', 'sabikun', 'sabina', 'sabita', 'sabnam', 'sadia',
  'sadiya', 'safia', 'sagufta', 'sahana', 'saika', 'saima', 'saira', 'sajeda',
  'sajida', 'sakila', 'sakina', 'salma', 'samia', 'samira', 'samiya', 'sana',
  'sanaz', 'sanchita', 'sandhya', 'sanjana', 'sanjida', 'santona', 'sara',
  'sarah', 'sarika', 'sarmin', 'sathi', 'sayma', 'seema', 'selina', 'setu',
  'shabana', 'shabnam', 'shafali', 'shahana', 'shaheda', 'shahnaz', 'shaila',
  'shaira', 'shakila', 'shalini', 'shamima', 'shammi', 'shampa', 'shamsun',
  'shamsunnahar', 'shanaz', 'shanta', 'sharifa', 'sharmila', 'sharmeen',
  'sharmin', 'shefali', 'sheli', 'shelly', 'sheuly', 'shila', 'shilpa',
  'shilpi', 'shimu', 'shirin', 'shiuli', 'shiuly', 'shobha', 'shoma', 'shormi',
  'shorna', 'shrabanti', 'shraboni', 'shreya', 'shuchi', 'shuchona', 'shukla',
  'siddika', 'simi', 'simran', 'sindhu', 'sita', 'smriti', 'snigdha', 'sofia',
  'sohana', 'soheli', 'soma', 'sonali', 'sonia', 'soniya', 'sophia', 'sraboni',
  'sristi', 'subarna', 'subha', 'suborna', 'suchana', 'suchitra', 'sudha',
  'suhana', 'sukla', 'sulata', 'sumaiya', 'sumana', 'sumi', 'sumiya', 'sumona',
  'sunanda', 'sunita', 'suprova', 'suraiya', 'suravi', 'surma', 'sushmita',
  'susmita', 'swapna', 'swarna', 'swati', 'syeda', 'tabassum', 'tahera',
  'tahia', 'tahmina', 'tahrima', 'taiyaba', 'tamanna', 'tanha', 'tania',
  'taniya', 'tanjila', 'tanjina', 'tanna', 'tanni', 'tanzila', 'tanzina',
  'tara', 'tarana', 'tarannum', 'tasfia', 'taslima', 'tasnia', 'tasnim',
  'tasnuva', 'tayeba', 'tithi', 'tohura', 'toma', 'tonima', 'tonni', 'trina',
  'trisha', 'tuli', 'tulip', 'tumpa', 'tushi', 'tusti', 'umma', 'umme',
  'ummey', 'urmi', 'urmila', 'usha', 'zakia', 'zara', 'zarin', 'zeba',
  'zinat', 'zinia', 'zinnat', 'zohra', 'zohora',
  // Bengali script female names & markers
  'আক্তার', 'খাতুন', 'বেগম', 'সুলতানা', 'পারভীন', 'ইয়াসমিন', 'জাহান',
  'নাহার', 'বানু', 'আফরোজা', 'ফাতেমা', 'নুসরাত', 'সাদিয়া', 'সুমাইয়া',
  'আয়েশা', 'তাসনিম', 'ফারহানা', 'তানজিনা', 'শারমিন', 'সাবিনা', 'রুবিনা',
  'নাসরিন', 'সালমা', 'হালিমা', 'কুলসুম', 'জান্নাত', 'মিম', 'তানিয়া',
]);

function detectHonorific(rawTokens: string[]): 'Mr.' | 'Ms.' {
  const cleaned = rawTokens
    .map((t) =>
      t
        .replace(/[^a-zA-Z\u0980-\u09FF]/g, '')
        .toLowerCase()
        .trim(),
    )
    .filter(Boolean);

  if (cleaned.some((t) => FEMALE_PREFIXES.has(t))) {
    return 'Ms.';
  }
  if (cleaned.some((t) => MALE_PREFIXES.has(t))) {
    return 'Mr.';
  }
  if (cleaned.some((t) => FEMALE_NAME_MARKERS.has(t))) {
    return 'Ms.';
  }
  return 'Mr.';
}

function formatFromFullName(rawName: string): string | null {
  const tokens = rawName
    .trim()
    .replace(/[.,]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return null;

  const honorific = detectHonorific(tokens);
  let startIdx = 0;
  while (startIdx < tokens.length) {
    const lower = tokens[startIdx].toLowerCase();
    if (SKIP_PREFIXES.has(lower) && startIdx < tokens.length - 1) {
      startIdx++;
    } else {
      break;
    }
  }

  const first = tokens[startIdx]?.replace(/[^a-zA-Z\u0980-\u09FF'-]/g, '') || '';
  if (!first) return null;

  // Handle two-letter initial like "Ad Doha"
  if (first.length <= 2 && startIdx + 1 < tokens.length) {
    const second =
      tokens[startIdx + 1]?.replace(/[^a-zA-Z\u0980-\u09FF'-]/g, '') || '';
    if (second) {
      return `${honorific} ${toTitleCase(first)} ${toTitleCase(second)}`;
    }
  }

  return `${honorific} ${toTitleCase(first)}`;
}

function formatFromEmail(email: string): string | null {
  const local = email.trim().split('@')[0] || '';
  if (!local) return null;

  const parts = local
    .split(/[._+-]+/)
    .map((p) => p.replace(/\d+$/g, '').replace(/[^a-zA-Z]/g, ''))
    .filter(Boolean);

  if (parts.length === 0) return null;

  const honorific = detectHonorific(parts);
  let startIdx = 0;
  while (startIdx < parts.length) {
    const lower = parts[startIdx].toLowerCase();
    if (SKIP_PREFIXES.has(lower) && startIdx < parts.length - 1) {
      startIdx++;
    } else {
      break;
    }
  }

  const chosen = parts[startIdx];
  if (!chosen || chosen.length < 2) return null;
  return `${honorific} ${toTitleCase(chosen)}`;
}

export function extractVisitorSalutation(params: {
  email?: string | null;
  displayName?: string | null;
  staffDirectory?: Record<string, string>;
}): string | null {
  const normalizedEmail = params.email?.trim().toLowerCase() || '';

  if (normalizedEmail && params.staffDirectory?.[normalizedEmail]) {
    const staffName = formatFromFullName(params.staffDirectory[normalizedEmail]);
    if (staffName) return staffName;
  }

  if (params.displayName?.trim()) {
    const fromDisplay = formatFromFullName(params.displayName);
    if (fromDisplay) return fromDisplay;
  }

  if (normalizedEmail) {
    return formatFromEmail(normalizedEmail);
  }

  return null;
}

export function buildWelcomeMessage(params: {
  botName: string;
  lang?: 'en' | 'bn';
  salutationName?: string | null;
}): string {
  const timeGreeting = getTimeGreetingBn();
  const greetingClause = params.salutationName
    ? `${timeGreeting}, *${params.salutationName}*`
    : timeGreeting;

  if (params.lang === 'en') {
    return `আসসালামু আলাইকুম! ${greetingClause}। Welcome to *${params.botName}*. How can I help you?`;
  }

  return `আসসালামু আলাইকুম! ${greetingClause}। *${params.botName}*-এ আপনাকে স্বাগতম। আমি আপনাকে কীভাবে সাহায্য করতে পারি?`;
}

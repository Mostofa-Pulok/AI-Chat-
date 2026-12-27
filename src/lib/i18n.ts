import type { UiLanguage } from '../types';

export const COPY = {
  en: {
    navOverview: 'Overview',
    navSheet: 'Sheet Data',
    navSimulator: 'Chat Preview',
    navGuide: 'Share Link',
    topCta: 'Open Chat Link',
    heroTitle: 'WhatsApp-Style Chatbot Powered by Google Sheets',
    heroSubtitle:
      'Connect your Google Sheet and share a single chat link. Anyone who clicks the link gets a WhatsApp-style chat that answers their questions directly from your sheet.',
    sourceAccount: 'Google Account',
    sourcePublicUrl: 'Public Sheet URL',
    sourceAddRow: 'Add / Edit Row',
    signInPrompt:
      'Sign in with Google to load any private Google Sheet directly from your Drive.',
    sheetIdPlaceholder: 'Paste Google Sheet URL or Spreadsheet ID...',
    loadTabs: 'Load Tabs',
    syncTab: 'Sync Tab to Bot',
    publicUrlHelp:
      'Paste a Google Sheet link shared as "Anyone with the link can view". Answers automatically stay synced with this sheet.',
    publicUrlPlaceholder: 'https://docs.google.com/spreadsheets/d/...',
    fetchPublicBtn: 'Sync Public Sheet',
    resetDemoBtn: 'Reset Sample Sheet',
    searchRowsPlaceholder: 'Search rows, products, or order IDs...',
    addRowBtn: 'Add Row to Sheet',
    simHeaderRole: 'Connected to Google Sheet',
    simPlaceholder: 'Ask in Bangla, Banglish, or English...',
    simClear: 'Clear',
    settingsTitle: '01. Bot Name & Reply Settings',
    businessNameLabel: 'Business / Page Name',
    botNameLabel: 'Assistant Name',
    replyLangLabel: 'Reply Language',
    fallbackLabel: 'Fallback Reply (when not in sheet)',
    saveSettingsBtn: 'Save Settings',
    shareTitle: '02. Your Shareable WhatsApp-Style Chat Link',
    shareDesc:
      'Share this link on Facebook, Instagram, your website, or SMS. When a user clicks it, a WhatsApp-style chat opens and answers using your Google Sheet.',
    shareUrlLabel: 'Public Chat Link',
    copyUrl: 'Copy Link',
    copiedUrl: 'Copied',
    openNewTab: 'Open Chat Link',
    previewFullBtn: 'Preview Full-Screen Chat',
    steps: [
      {
        title: '1. Connect Your Google Sheet',
        body: 'Sign in with Google or paste a shared Google Sheet URL. Keep columns clear (such as Product, Price, Stock, Order ID, or FAQ).',
      },
      {
        title: '2. Customize Bot Name',
        body: 'Set your business name and choose whether replies auto-match the customer language (Bangla, Banglish, or English).',
      },
      {
        title: '3. Share the Chat Link',
        body: 'Copy the link above and send it to customers. Clicking it opens the clean WhatsApp-style chat right in their browser.',
      },
    ],
  },
  bn: {
    navOverview: 'ওভারভিউ',
    navSheet: 'শিট ডেটা',
    navSimulator: 'চ্যাট প্রিভিউ',
    navGuide: 'শেয়ার লিংক',
    topCta: 'চ্যাট লিংক খুলুন',
    heroTitle: 'Google Sheet থেকে পরিচালিত WhatsApp-এর মতো চ্যাটবট',
    heroSubtitle:
      'আপনার Google Sheet কানেক্ট করে একটি চ্যাট লিংক শেয়ার করুন। ইউজার ওই লিংকে ক্লিক করলেই WhatsApp-এর মতো চ্যাট ওপেন হবে এবং আপনার শিটের তথ্য থেকে উত্তর দেবে।',
    sourceAccount: 'গুগল অ্যাকাউন্ট',
    sourcePublicUrl: 'পাবলিক শিট লিংক',
    sourceAddRow: 'নতুন সারি যোগ করুন',
    signInPrompt:
      'আপনার প্রাইভেট Google Sheet সরাসরি লোড করতে Google দিয়ে সাইন-ইন করুন।',
    sheetIdPlaceholder: 'Google Sheet-এর লিংক বা Spreadsheet ID দিন...',
    loadTabs: 'ট্যাব লোড করুন',
    syncTab: 'বটে সিঙ্ক করুন',
    publicUrlHelp:
      '"Anyone with the link can view" শেয়ার করা Google Sheet লিংক এখানে দিন। চ্যাটবট এখান থেকেই তথ্য নেবে।',
    publicUrlPlaceholder: 'https://docs.google.com/spreadsheets/d/...',
    fetchPublicBtn: 'পাবলিক শিট সিঙ্ক করুন',
    resetDemoBtn: 'স্যাম্পল শিট রিসেট',
    searchRowsPlaceholder: 'পণ্য, দাম বা অর্ডার আইডি খুঁজুন...',
    addRowBtn: 'শিটে নতুন তথ্য যোগ করুন',
    simHeaderRole: 'Google Sheet-এর সাথে সংযুক্ত',
    simPlaceholder: 'বাংলা, বাংলিশ বা ইংরেজিতে প্রশ্ন লিখুন...',
    simClear: 'মুছুন',
    settingsTitle: '০১. বটের নাম ও উত্তর দেওয়ার নিয়ম',
    businessNameLabel: 'ব্যবসা বা পেজের নাম',
    botNameLabel: 'অ্যাসিস্ট্যান্টের নাম',
    replyLangLabel: 'উত্তরের ভাষা',
    fallbackLabel: 'শিটে তথ্য না থাকলে যে উত্তর দেবে',
    saveSettingsBtn: 'সেটিংস সেভ করুন',
    shareTitle: '০২. আপনার শেয়ারযোগ্য WhatsApp-স্টাইল চ্যাট লিংক',
    shareDesc:
      'এই লিংকটি Facebook, ওয়েবসাইট বা মেসেজে শেয়ার করুন। কেউ লিংকে ক্লিক করলেই সরাসরি WhatsApp-এর মতো চ্যাট ওপেন হবে এবং Google Sheet থেকে তথ্য নিয়ে উত্তর দেবে।',
    shareUrlLabel: 'পাবলিক চ্যাট লিংক',
    copyUrl: 'লিংক কপি করুন',
    copiedUrl: 'কপি হয়েছে',
    openNewTab: 'নতুন ট্যাবে খুলুন',
    previewFullBtn: 'ফুল-স্ক্রিন চ্যাট দেখুন',
    steps: [
      {
        title: '১. Google Sheet কানেক্ট করুন',
        body: 'উপরে Google Sign-In করে প্রাইভেট শিট সিলেক্ট করুন অথবা শেয়ার করা Google Sheet লিংক দিন। কলামগুলো পরিষ্কার রাখুন (যেমন: Product, Price, Stock, Order ID)।',
      },
      {
        title: '২. বটের নাম ও ভাষা ঠিক করুন',
        body: 'বাম পাশ থেকে আপনার ব্যবসার নাম এবং বাংলা/বাংলিশ/ইংরেজি অটো-রিপ্লাই সেট করুন।',
      },
      {
        title: '৩. লিংক শেয়ার করুন',
        body: 'উপরের চ্যাট লিংকটি কপি করে ইউজারদের দিন। লিংকে ক্লিক করলেই তারা সরাসরি চ্যাটে প্রশ্ন করতে পারবে।',
      },
    ],
  },
} as const;

export function t(lang: UiLanguage) {
  return COPY[lang];
}

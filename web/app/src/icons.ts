export const ICONS: Record<string, string> = {
  reading:
    '<path d="M12 6.2C9.700 4.700 6.700 4.300 3.500 4.600v13.200c3.200-.3 6.200.1 8.500 1.600 2.300-1.500 5.300-1.900 8.500-1.600V4.600c-3.200-.3-6.200.1-8.500 1.600zM12 6.200v13.200"/>',
  library: '<path d="M4 4.500h4v15H4zM8 4.500h4v15H8zM13.200 5.600l3.800-1.100 4 14-3.800 1.100z"/>',
  devices:
    '<rect x="3" y="4.500" width="12" height="15" rx="1.500"/><path d="M18 8.500h1.500A1.500 1.500 0 0 1 21 10v8a1.500 1.500 0 0 1-1.500 1.500H18M8 16.500h2"/>',
  koreader:
    '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8.500 7h7M8.500 10h7M8.500 13h4M9 18h6"/>',
  account:
    '<circle cx="12" cy="8.300" r="3.800"/><path d="M4.800 20c.5-3.700 3.300-5.700 7.200-5.700s6.700 2 7.200 5.700"/>',
  settings:
    '<path d="M4 7.500h9M17.500 7.500H20M4 16.500h2.500M11 16.500h9"/><circle cx="15.200" cy="7.500" r="2.200"/><circle cx="8.800" cy="16.500" r="2.200"/>',
  friends:
    '<circle cx="9" cy="8.500" r="3.300"/><path d="M2.800 19c.4-3.200 2.800-5 6.200-5s5.800 1.800 6.200 5M15.500 5.500a3.300 3.300 0 0 1 0 6M17.500 14.400c2.100.6 3.400 2.200 3.700 4.600"/>',
  request: '<path d="M4 5h16v11.500h-8L7.500 20v-3.500H4z"/><path d="M12 8v5.500M9.300 10.700h5.400"/>',
  scan: '<path d="M19.500 12a7.500 7.500 0 1 1-2.300-5.400M19.500 3.500v4h-4"/>',
  bell: '<path d="M6 16.500V11a6 6 0 0 1 12 0v5.500l1.500 1.500h-15zM10 20.800h4"/>',
  key: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M17.500 12v3.500M21 12v2.500"/>',
  leave: '<path d="M10 4H5v16h5M9.500 12H20M16 8l4 4-4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  down: '<path d="m7 10 5 5 5-5"/>',
  panels:
    '<rect x="4" y="3.500" width="16" height="17" rx="1"/><path d="M4 10.500h16M13 3.500v7M9.500 10.500v10"/>',
  page: '<rect x="5" y="3.500" width="14" height="17" rx="1"/>',
  search: '<circle cx="10.500" cy="10.500" r="6"/><path d="m15 15 5 5"/>',
  offline:
    '<path d="M3 3l18 18M8.500 15.500a5 5 0 0 1 6-.7M5.300 12.200a9.500 9.500 0 0 1 4-2.400M13.500 9.300a9.500 9.500 0 0 1 5.200 2.900M2.500 8.700A14 14 0 0 1 6 6.500M10.500 5.200a14 14 0 0 1 11 3.500M12 19v.01"/>',
  saved: '<path d="M12 4v10M8 10.500l4 4 4-4M5 19h14"/>',
  back: '<path d="M14.500 5 8 12l6.500 7"/>',
  forward: '<path d="M9.500 5 16 12l-6.500 7"/>',
  bookmark: '<path d="M7 3.500h10v17l-5-4-5 4z"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  // Lines of a page with the margin's brace beside them. It always comes with a word.
  ask: '<path d="M8.500 3.500C5.700 3.500 6.300 6.500 6.300 8.700S5.900 11.800 3.500 12c2.400.2 2.800 1.100 2.800 3.300S5.700 20.500 8.500 20.500M12 6.800h8.500M12 12h8.500M12 17.200h5"/>',
  note: '<path d="M4 20l1-4.500L16 4.500 19.500 8 8.500 19z"/>',
  file: '<path d="M12 16V5M8 8.500l4-4 4 4M4.500 14v5h15v-5"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>',
  return: '<path d="M9 6 4.500 10.500 9 15M5 10.500h9a5 5 0 0 1 0 10h-3"/>',
  kindle: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 6.500h8v9H8zM10.500 18.300h3"/>',
  kobo: '<path d="M6 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6zM9 6.500h6v11H9zM18 9.500h1.500v5H18"/>',
  books:
    '<rect x="4" y="3.500" width="16" height="17" rx="4"/><path d="M12 9c-1.500-1-3-1.200-5-1v7.500c2-.2 3.500 0 5 1 1.500-1 3-1.200 5-1V8c-2-.2-3.500 0-5 1zM12 9v7.500"/>',
  app: '<rect x="4" y="4" width="7" height="7" rx="1.500"/><rect x="13" y="4" width="7" height="7" rx="1.500"/><rect x="4" y="13" width="7" height="7" rx="1.500"/><path d="M16.500 13.500v6M13.500 16.500h6"/>',
  computer: '<rect x="4" y="5" width="16" height="11" rx="1.500"/><path d="M2 19.500h20"/>',
  share:
    '<path d="M12 3v11.500M8.200 6.600 12 2.900l3.800 3.700M8 10H6.500A1.500 1.500 0 0 0 5 11.500v7.500A1.500 1.500 0 0 0 6.500 20.500h11a1.500 1.500 0 0 0 1.500-1.500v-7.500A1.500 1.500 0 0 0 17.500 10H16"/>',
  remove:
    '<path d="M4.500 7h15M9.500 7V4.500h5V7M6.500 7l.8 12.500h9.400L17.500 7M10.300 10.500V16M13.700 10.500V16"/>',
  add: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.500v7M8.500 12h7"/>',
  pageMenu: '<path d="M3.500 6.500h17M3.500 12h17M3.500 17.500h11"/>',
  more: '<circle cx="12" cy="5.500" r="1.200" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.200" fill="currentColor" stroke="none"/><circle cx="12" cy="18.500" r="1.200" fill="currentColor" stroke="none"/>',
};

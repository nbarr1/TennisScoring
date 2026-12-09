import {
  canManageDivision,
  currentSeasonForDate,
  divisionCurrentSeason,
  defaultSeasonOptions,
  formatDivisionLevelName,
  formatSeasonName,
  parseSeasonId,
  seasonId,
  seasonOptionsWithData,
  toCsv,
} from '../..';

describe('division season helpers', () => {
  it('reads season ids and rejects anything else', () => {
    expect(parseSeasonId('fall-2023')).toEqual({ id: 'fall-2023', year: 2023, half: 'fall', name: 'Fall 2023' });
    expect(parseSeasonId('summer-2023')).toBeNull();
    expect(parseSeasonId('fall-23')).toBeNull();
    expect(parseSeasonId(undefined)).toBeNull();
  });

  it('adds every season a division holds data for to the default window, oldest first', () => {
    const ids = seasonOptionsWithData(
      ['fall-2026', 'spring-2022', 'fall-2022', 'not-a-season', 'spring-2022', 7],
      new Date('2026-05-13T00:00:00Z'),
    ).map((s) => s.id);
    expect(ids).toEqual([
      'spring-2022',
      'fall-2022',
      'spring-2025',
      'fall-2025',
      'spring-2026',
      'fall-2026',
      'spring-2027',
      'fall-2027',
    ]);
  });

  it('formats canonical Spring/Fall season identifiers and labels', () => {
    expect(seasonId(2026, 'spring')).toBe('spring-2026');
    expect(formatSeasonName(2026, 'fall')).toBe('Fall 2026');
  });

  it('selects spring for January through June and fall for July through December', () => {
    expect(currentSeasonForDate(new Date('2026-05-13T00:00:00Z'))).toEqual({
      id: 'spring-2026',
      year: 2026,
      half: 'spring',
      name: 'Spring 2026',
    });
    expect(currentSeasonForDate(new Date('2026-10-01T00:00:00Z')).id).toBe('fall-2026');
  });

  it('builds adjacent year season options', () => {
    expect(defaultSeasonOptions(new Date('2026-05-13T00:00:00Z')).map((s) => s.id)).toEqual([
      'spring-2025',
      'fall-2025',
      'spring-2026',
      'fall-2026',
      'spring-2027',
      'fall-2027',
    ]);
  });

  it('formats default level names', () => {
    expect(formatDivisionLevelName('beginner', 'doubles')).toBe('Beginner Doubles');
  });

  it('escapes csv values', () => {
    expect(toCsv([['Name', 'Note'], ['Ava', 'Won "fast", then left']])).toBe(
      'Name,Note\nAva,"Won ""fast"", then left"\n',
    );
  });

  it('neutralizes text a spreadsheet would run as a formula', () => {
    expect(toCsv([['=HYPERLINK("http://x","y")', '+1', '-2', '@SUM(A1)']])).toBe(
      `"'=HYPERLINK(""http://x"",""y"")",'+1,'-2,'@SUM(A1)\n`,
    );
  });

  it('leaves numbers alone, including negative ones', () => {
    expect(toCsv([[-3, 0, 12]])).toBe('-3,0,12\n');
  });
});

describe('divisionCurrentSeason', () => {
  const july = new Date(Date.UTC(2026, 6, 3));

  it('uses the season the leaders marked current', () => {
    expect(divisionCurrentSeason({ activeSeasonId: 'spring-2026' }, july).id).toBe('spring-2026');
  });

  it('falls back to the calendar season when none is marked or the mark is malformed', () => {
    expect(divisionCurrentSeason({}, july).id).toBe('fall-2026');
    expect(divisionCurrentSeason(null, july).id).toBe('fall-2026');
    expect(divisionCurrentSeason({ activeSeasonId: 'summer-2026' }, july).id).toBe('fall-2026');
  });
});

describe('canManageDivision', () => {
  const division = { leaderIds: ['lead'] };

  it('is true for a leader of this division', () => {
    expect(canManageDivision(division, 'lead', 'division_leader')).toBe(true);
  });

  it('is false for a leader of another division', () => {
    expect(canManageDivision(division, 'other', 'division_leader')).toBe(false);
  });

  it('is true for admins and app developers anywhere', () => {
    expect(canManageDivision(division, 'x', 'admin')).toBe(true);
    expect(canManageDivision(null, 'x', 'app_developer')).toBe(true);
  });

  it('follows leaderIds even when the role was never raised', () => {
    expect(canManageDivision(division, 'lead', 'player')).toBe(true);
    expect(canManageDivision(division, null, 'admin')).toBe(false);
  });
});

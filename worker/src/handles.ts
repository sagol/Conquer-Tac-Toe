// Generated handles (D-27): an adjective, a noun and three digits, such as QuietComet417. Nobody types a handle, so
// no real name, email or free text can become one. The lists are curated to be neutral; the blocklist catches a
// word that only forms across the join. The form never matches p<digits>, dev-, deleted- or ~ (4.3).
export const ADJECTIVES =
  `Amber Brave Bright Calm Clever Cosmic Crisp Daring Eager Fair Fast Fearless Gentle Golden Grand Happy
  Honest Humble Jolly Keen Kind Lively Lucky Lunar Merry Mighty Misty Modest Noble Polar Proud Quick Quiet Rapid
  Royal Ruby Rustic Silent Silver Sleek Smart Solar Steady Stellar Sunny Swift Tidy Witty`.split(/\s+/);
export const NOUNS =
  `Acorn Anchor Arrow Atlas Badger Beacon Birch Bison Cedar Comet Condor Coral Crane Delta Dolphin Eagle Ember
  Falcon Fern Finch Fjord Fox Glacier Harbor Hawk Heron Island Lantern Lark Lynx Maple Meadow Meteor Orbit Otter
  Owl Panda Pebble Pine Planet Puffin Quasar Raven River Rocket Sparrow Summit Tiger Willow`.split(/\s+/);
const BLOCKED = ['ass', 'cum', 'die', 'fag', 'gay', 'hoe', 'kkk', 'nazi', 'rape', 'sex', 'slut', 'tit'];
const FORM = /^([A-Z][a-z]+)([A-Z][a-z]+)(\d{3})$/;

const pick = (list: string[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];
const blocked = (handle: string) => BLOCKED.some((word) => handle.toLowerCase().includes(word));

// True for a handle this generator could have offered: listed words, three digits, no blocked word.
export function isOffered(handle: string) {
  const m = FORM.exec(handle);
  return !!m && ADJECTIVES.includes(m[1]) && NOUNS.includes(m[2]) && !blocked(handle);
}

export function generate(): string {
  const digits = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000).padStart(3, '0');
  const handle = pick(ADJECTIVES) + pick(NOUNS) + digits;
  return blocked(handle) ? generate() : handle;
}

// Random player names — the suggested default for a phone without a saved
// name (src/phone/phone.ts); the player can edit it at any time.

const ADJECTIVES = [
  'Amber', 'Cosmic', 'Velvet', 'Neon', 'Mellow', 'Sonic',
  'Rusty', 'Lucky', 'Sunny', 'Funky', 'Quiet', 'Swift',
]

const ANIMALS = [
  'Otter', 'Fox', 'Panda', 'Falcon', 'Koala', 'Tiger',
  'Heron', 'Llama', 'Wolf', 'Sloth', 'Robin', 'Badger',
]

/** Fun default name — "Amber Otter-37": adjective + animal + 2-digit number. */
export function randomPlayerName(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]
  const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)]
  const num = String(Math.floor(Math.random() * 100)).padStart(2, '0')
  return `${adj} ${animal}-${num}`
}

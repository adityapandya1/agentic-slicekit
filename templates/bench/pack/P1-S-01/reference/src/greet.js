export function greet(name) {
  if (typeof name !== 'string') throw new TypeError('a name is required');
  if (name.trim().length < 1) throw new Error('a name is required');
  return `Hello, ${name}!`;
}

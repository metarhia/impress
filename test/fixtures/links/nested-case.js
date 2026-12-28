({
  name: 'nested',
  run: async (t) => {
    await t.test('first', async (t) => {
      await t.test('deep', () => {
        const value = undefined;
        return value.missing;
      });
    });
    await t.test('captures the console', async () => {
      const saved = console.error;
      console.error = () => {};
      try {
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
      } finally {
        console.error = saved;
      }
    });
    await t.test('with a cause', () => {
      const cause = new RangeError('Inner reason');
      throw new Error('Outer reason', { cause });
    });
  },
});

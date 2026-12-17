({
  name: 'reported late',
  run: async (t) => {
    for (let i = 0; i < 20; i++) await t.test(`step ${i}`, () => {});
    throw new Error('Failed before its report');
  },
});

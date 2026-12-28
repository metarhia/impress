({
  name: 'keeps the console',
  run: async () => {
    for (const name of ['debug', 'info', 'warn', 'error']) {
      console[name] = () => {};
    }
    throw new Error('Console was never given back');
  },
});

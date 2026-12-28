({
  name: 'never ends',
  run: async () => {
    for (const name of ['debug', 'info', 'warn', 'error']) {
      console[name] = () => {};
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5000);
    });
  },
});

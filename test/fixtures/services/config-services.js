({
  grace: 1200,
  queue: { concurrency: 8, size: 8, timeout: 500 },
  units: {
    svc: {
      methods: {
        long: {
          timeout: 0,
          queue: { concurrency: 2, size: 2, timeout: 500 },
        },
      },
    },
  },
});

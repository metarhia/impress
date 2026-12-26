({
  timeout: 5000,
  grace: 2500,
  queue: { concurrency: 100, size: 1000, timeout: 3000 },
  units: {
    storage: {
      timeout: 5000,
      queue: { concurrency: 64, size: 256, timeout: 3000 },
      methods: {
        read: {
          timeout: 0,
          queue: { concurrency: 16, size: 64, timeout: 3000 },
        },
      },
    },
  },
});

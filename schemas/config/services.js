({
  timeout: '?number',
  client: '?number',
  grace: '?number',
  queue: {
    type: 'schema',
    required: false,
    schema: { concurrency: 'number', size: 'number', timeout: 'number' },
  },
  units: {
    object: {
      string: {
        timeout: '?number',
        client: '?number',
        queue: {
          type: 'schema',
          required: false,
          schema: { concurrency: 'number', size: 'number', timeout: 'number' },
        },
        methods: {
          object: {
            string: {
              timeout: '?number',
              client: '?number',
              queue: {
                type: 'schema',
                required: false,
                schema: {
                  concurrency: 'number',
                  size: 'number',
                  timeout: 'number',
                },
              },
            },
          },
          required: false,
        },
      },
    },
    required: false,
  },
});

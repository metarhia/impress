async () => {
  const state = { aborted: [], started: [], ignoring: 0 };

  const wait = (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve('done'), ms);
      const onAbort = () => {
        clearTimeout(timer);
        state.aborted.push(signal.reason.code);
        resolve({ aborted: signal.reason.code });
      };
      if (signal.aborted) return void onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const hidden = async () => 'hidden';

  const unregister = application.register('svc', {
    echo: async ({ text }) => text,
    slow: async ({ ms }, context) => wait(ms, context.signal),
    long: async ({ ms }, context) => {
      state.started.push(ms);
      return wait(ms, context.signal);
    },
    ignore: async ({ ms }) => {
      state.ignoring++;
      await new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
      return 'late';
    },
    state: async () => state,
    names: async () => application.introspect(['svc', 'temp']),
    drop: async () => {
      application.register('who', { worker: async () => application.worker });
      if (application.worker.owner) {
        application.register('owned', { root: async () => 'opened' });
      }

      application.register('temp', { one: async () => 1 })();
      return Object.keys(await application.introspect(['temp']));
    },
    leave: async () => unregister(),
  });

  application.register('who', { worker: async () => application.worker });
  if (application.worker.owner) {
    application.register('owned', { root: async () => 'opened' });
  }

  application.register('temp', { one: async () => hidden() });
  application.register('closed', { one: async () => 1 }, { access: 'session' });
};

async () => {
  const ran = [];
  const mark = (name) => async () => {
    ran.push(name);
    return name;
  };
  let leave = () => {};

  const who = async (args, context) => {
    const { endpoint } = context.protection;
    const peer = endpoint.peer?.fingerprint ?? null;
    return { sealed: context.sealed, state: endpoint.state, peer };
  };

  // The same call as api/bnd/export.js, from a registered method
  const bind = async ({ label, bytes, via }, context) => {
    const data = bytes === undefined ? undefined : new Uint8Array(bytes);
    const owner = via === 'client' ? context.client : context;
    // A Uint8Array of this sandbox is not one of the main realm
    const outer = Object.getPrototypeOf(node.buffer.Buffer);
    const sandboxed = data === undefined || !(data instanceof outer);
    try {
      const binding = Array.from(await owner.exportBinding(label, data));
      return { binding, sandboxed };
    } catch (error) {
      return { error: error.code ?? error.name };
    }
  };

  application.register('reg', { export: bind });
  application.register('open', {
    ping: async () => 'pong',
    who,
    ran: async () => ran,
    leave: async () => leave(),
    again: async () => {
      application.register('temp', { one: mark('again/one') });
    },
  });
  application.register(
    'shut',
    { ping: mark('shut/ping'), who },
    { protect: true },
  );
  application.register('part', {
    secret: mark('part/secret'),
    plain: mark('part/plain'),
  });
  application.register('cfg', { a: mark('cfg/a'), b: mark('cfg/b') });
  application.register('both', { one: mark('both/one') }, { protect: true });
  const unregister = application.register(
    'temp',
    { one: mark('temp/one') },
    { protect: true },
  );
  leave = () => unregister();
};

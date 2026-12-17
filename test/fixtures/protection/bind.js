({
  access: 'public',
  method: async ({ label, bytes, via }) => {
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
  },
});

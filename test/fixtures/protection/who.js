({
  access: 'public',
  method: async () => ({
    sealed: context.sealed,
    peer: context.protection.endpoint.peer?.fingerprint ?? null,
  }),
});

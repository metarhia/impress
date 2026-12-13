({
  session: { enum: ['off', 'auto', 'required'], required: false },
  requireKey: '?boolean',
  names: { array: 'string', required: false },
  protect: { array: 'string', required: false },
  timeout: '?number',
});

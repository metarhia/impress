import type { Schema } from 'metaschema';
import type { Context } from 'metacom';

export type Access = 'public' | 'session';

// A method as clients call it: the unit without its version
export interface CallTarget {
  unit: string;
  method: string;
}

export interface Procedure {
  methodName: string;
  parameters: Schema | null;
  returns: Schema | null;
  access: Access;
  protect: boolean;
  timeout: number;
  target: CallTarget | null;
  invoke(context: Context, args?: object): Promise<unknown>;
  enter(context: Context): Promise<void>;
  leave(context: Context): void;
}

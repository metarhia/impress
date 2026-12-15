import type { Schema } from 'metaschema';
import type { Context } from 'metacom';

export type Access = 'public' | 'session';

export interface Procedure {
  methodName: string;
  parameters: Schema | null;
  returns: Schema | null;
  access: Access;
  protect: boolean;
  timeout: number;
  invoke(context: Context, args?: object): Promise<unknown>;
  enter(context: Context): Promise<void>;
  leave(context: Context): void;
}

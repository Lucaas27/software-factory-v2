export type Message = { to: string; subject: string; text: string };

// All email goes through this interface so providers can be swapped and tests can use a fake.
export type Mailer = { send(message: Message): Promise<void> };

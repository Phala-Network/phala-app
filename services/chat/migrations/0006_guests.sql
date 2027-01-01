-- Who used the invitation code of a trial. Empty where nobody needs one.
create table guests (
  issuer text not null,
  subject text not null,
  primary key (issuer, subject)
);

import { createAppStoreMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { TranslatableError } from '@/types/error.types';
import { arktypeResolver } from '@hookform/resolvers/arktype';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type } from 'arktype';
import { useId } from 'react';
import { useForm } from 'react-hook-form';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { AppStoreError } from '../app-stores-table/app-store-error';

export const AddAppStoreDialog = () => {
  const { t } = useTranslation();
  const addAppStoreDisclosure = useDisclosure();
  const queryClient = useQueryClient();

  const schema = type({
    name: type('string').atLeastLength(1).atMostLength(16),
    url: 'string.url',
  });

  type FormValues = typeof schema.infer;

  const { register, reset, handleSubmit, formState } = useForm<FormValues>({
    resolver: arktypeResolver(schema),
  });

  const createAppStore = useMutation({
    ...createAppStoreMutation(),
    meta: { invalidates: false },
    onSuccess: (store) => {
      const affectsStore = appStoreMutationInvalidation(store.slug);
      void queryClient.invalidateQueries({ predicate: ({ queryKey }) => affectsStore(queryKey) });
      toast.success(t('APP_STORE_ADD_SUCCESS'));
      addAppStoreDisclosure.close();
      reset();
    },
  });

  const onSubmit = (values: FormValues) => {
    createAppStore.mutate({ body: values });
  };

  const formId = useId();

  return (
    <div className="mt-3">
      <Button
        onClick={() => {
          if (createAppStore.isError) createAppStore.reset();
          addAppStoreDisclosure.open();
        }}
        intent="primary"
        disabled={createAppStore.isPending}
      >
        {t('APP_STORE_ADD_BUTTON')}
      </Button>
      <Dialog
        open={addAppStoreDisclosure.isOpen}
        onOpenChange={(open) => {
          if (open && createAppStore.isError) createAppStore.reset();
          addAppStoreDisclosure.toggle(open);
        }}
      >
        <DialogContent className="app-store-dialog">
          <DialogHeader>
            <DialogTitle>{t('APP_STORE_ADD_DIALOG_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="d-flex flex-column">
            <form onSubmit={handleSubmit(onSubmit)} id={formId}>
              <Input
                label={t('APP_STORE_ADD_FORM_NAME')}
                error={formState.errors.name?.message}
                disabled={createAppStore.isPending}
                type="text"
                placeholder="my-awesome-repo"
                {...register('name', {
                  onChange: () => {
                    if (createAppStore.isError) createAppStore.reset();
                  },
                })}
              />
              <Input
                label={t('APP_STORE_ADD_FORM_URL')}
                className="mt-3"
                error={formState.errors.url?.message}
                disabled={createAppStore.isPending}
                type="text"
                placeholder="https://github.com/myusername/my-awesome-repo"
                {...register('url', {
                  onChange: () => {
                    if (createAppStore.isError) createAppStore.reset();
                  },
                })}
              />
            </form>
            <AppStoreError error={createAppStore.error as TranslatableError | null} />
          </DialogDescription>
          <DialogFooter>
            <Button loading={createAppStore.isPending} type="submit" intent="success" form={formId}>
              {t('APP_STORE_ADD_FORM_SUBMIT')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};

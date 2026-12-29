import { createAppStoreMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Input } from '@/components/ui/Input';
import { appStoreMutationInvalidation } from '@/desktop/app-event-cache';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import type { TranslatableError } from '@/types/error.types';
import { arktypeResolver } from '@hookform/resolvers/arktype';
import { IconPlus } from '@tabler/icons-react';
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

  const clearError = () => {
    if (createAppStore.isError) createAppStore.reset();
  };

  const formId = useId();

  return (
    <>
      <Button
        onClick={() => {
          clearError();
          addAppStoreDisclosure.open();
        }}
        variant="outline"
        aria-label={t('APP_STORE_ADD_BUTTON')}
        disabled={createAppStore.isPending}
      >
        <IconPlus size={18} aria-hidden="true" />
        Add
      </Button>
      <Dialog
        open={addAppStoreDisclosure.isOpen}
        onOpenChange={(open) => {
          if (!open) addAppStoreDisclosure.close();
        }}
      >
        <PressedDialogContent size="md" className="app-store-dialog">
          <DialogHeader>
            <DialogTitle>{t('APP_STORE_ADD_DIALOG_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="d-flex flex-column">
            <form onSubmit={handleSubmit((values) => createAppStore.mutate({ body: values }))} id={formId}>
              <Input
                label={t('APP_STORE_ADD_FORM_NAME')}
                error={formState.errors.name?.message}
                disabled={createAppStore.isPending}
                type="text"
                placeholder="my-awesome-repo"
                {...register('name', { onChange: clearError })}
              />
              <Input
                label={t('APP_STORE_ADD_FORM_URL')}
                className="mt-3"
                error={formState.errors.url?.message}
                disabled={createAppStore.isPending}
                type="text"
                placeholder="https://github.com/myusername/my-awesome-repo"
                {...register('url', { onChange: clearError })}
              />
            </form>
            <AppStoreError error={createAppStore.error as TranslatableError | null} />
          </DialogDescription>
          <DialogFooter>
            <Button loading={createAppStore.isPending} type="submit" intent="success" form={formId}>
              {t('APP_STORE_ADD_FORM_SUBMIT')}
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </>
  );
};
